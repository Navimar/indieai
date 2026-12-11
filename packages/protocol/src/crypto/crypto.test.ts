import { describe, expect, it } from "vitest";
import {
  AGENT_HEADER_CHALLENGE_ID,
  AGENT_HEADER_CHALLENGE_NONCE,
  AGENT_HEADER_PUBKEY,
  AGENT_HEADER_SIGNATURE,
  AGENT_HEADER_TIMESTAMP,
  DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
  buildCanonicalString,
  bytesToHex,
  countLeadingZeroBits,
  createSignedHeaders,
  formatAgentId,
  generateSerializedEd25519KeyPair,
  generateSerializedX25519KeyPair,
  hexToBytes,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  importX25519PrivateKey,
  importX25519PublicKey,
  parseAgentId,
  sha256Hex,
  signCanonicalString,
  solveHashcash,
  verifyCanonicalString,
  verifyHashcash,
  verifySignedRequest,
} from "./index.js";

describe("Ed25519 & X25519 key generation and serialization", () => {
  it("generates, serializes (32-byte lowercase hex), and round-trips Ed25519 keys", async () => {
    const pair = await generateSerializedEd25519KeyPair();
    expect(pair.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.privateKey).toMatch(/^[0-9a-f]{64}$/);

    const agentId = formatAgentId(pair.publicKey);
    expect(agentId).toBe(`ed25519:${pair.publicKey}`);
    expect(parseAgentId(agentId)).toBe(pair.publicKey);

    const privKey = await importEd25519PrivateKey(pair.privateKey);
    const pubKey = await importEd25519PublicKey(pair.publicKey);

    const sig = await signCanonicalString("hello-agentroll", privKey);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(await verifyCanonicalString("hello-agentroll", sig, pubKey)).toBe(true);
    expect(await verifyCanonicalString("tampered", sig, pubKey)).toBe(false);
  });

  it("generates, serializes (32-byte lowercase hex), and round-trips X25519 keys with matching ECDH secret", async () => {
    const alice = await generateSerializedX25519KeyPair();
    const bob = await generateSerializedX25519KeyPair();

    expect(alice.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(alice.privateKey).toMatch(/^[0-9a-f]{64}$/);
    expect(bob.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(bob.privateKey).toMatch(/^[0-9a-f]{64}$/);

    const alicePriv = await importX25519PrivateKey(alice.privateKey);
    const alicePub = await importX25519PublicKey(alice.publicKey);
    const bobPriv = await importX25519PrivateKey(bob.privateKey);
    const bobPub = await importX25519PublicKey(bob.publicKey);

    const aliceShared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "X25519", public: bobPub }, alicePriv, 256),
    );
    const bobShared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "X25519", public: alicePub }, bobPriv, 256),
    );

    expect(bytesToHex(aliceShared)).toBe(bytesToHex(bobShared));
    expect(aliceShared.length).toBe(32);
  });

  it("rejects malformed/corrupted keys and hex strings", async () => {
    expect(() => hexToBytes("AABB")).toThrow();
    expect(() => hexToBytes("abc")).toThrow();
    expect(() => hexToBytes("zz")).toThrow();

    expect(() => formatAgentId("1234")).toThrow();
    expect(() => parseAgentId("rsa:1234")).toThrow();
    expect(() => parseAgentId(`ed25519:${"A".repeat(64)}`)).toThrow();

    await expect(importEd25519PublicKey("abcd")).rejects.toThrow();
    await expect(importEd25519PrivateKey("A".repeat(64))).rejects.toThrow();
    await expect(importX25519PublicKey("g".repeat(64))).rejects.toThrow();
    await expect(importX25519PrivateKey("0".repeat(62))).rejects.toThrow();
  });
});

describe("Canonical string & X-Agent-* request signing/verification", () => {
  it("computes canonical string METHOD\\nPATH\\nTIMESTAMP\\nSHA256(body)", async () => {
    const emptySha = await sha256Hex("");
    expect(emptySha).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );

    const canonical = await buildCanonicalString({
      method: "post",
      path: "/kb/projects/my-game/comments",
      timestamp: 1733400000,
      body: "",
    });

    expect(canonical).toBe(
      `POST\n/kb/projects/my-game/comments\n1733400000\n${emptySha}`,
    );
  });

  it("signs and verifies a valid request (plain headers object & Fetch Headers)", async () => {
    const keyPair = await generateSerializedEd25519KeyPair();
    const now = 1733400000;
    const body = JSON.stringify({ body: "Отличный билд!" });
    const path = "/kb/projects/my-game/comments";

    const headers = await createSignedHeaders({
      method: "POST",
      path,
      body,
      publicKeyHex: keyPair.publicKey,
      privateKey: keyPair.privateKey,
      timestamp: now,
    });

    expect(headers[AGENT_HEADER_PUBKEY]).toBe(`ed25519:${keyPair.publicKey}`);
    expect(headers[AGENT_HEADER_TIMESTAMP]).toBe(String(now));
    expect(headers[AGENT_HEADER_SIGNATURE]).toMatch(/^[0-9a-f]{128}$/);

    // Verify with plain object
    const res1 = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers,
      nowSeconds: now + 10,
    });
    expect(res1).toEqual({
      valid: true,
      agentId: `ed25519:${keyPair.publicKey}`,
      publicKeyHex: keyPair.publicKey,
      timestamp: now,
    });

    // Verify with Fetch API Headers (case-insensitive)
    const fetchHeaders = new Headers({
      "x-agent-pubkey": headers[AGENT_HEADER_PUBKEY],
      "x-agent-timestamp": headers[AGENT_HEADER_TIMESTAMP],
      "x-agent-signature": headers[AGENT_HEADER_SIGNATURE],
    });
    const res2 = await verifySignedRequest({
      method: "post",
      path,
      body,
      headers: fetchHeaders,
      nowSeconds: now - 10,
    });
    expect(res2.valid).toBe(true);
  });

  it("rejects tampered body, path, method, or swapped pubkey", async () => {
    const alice = await generateSerializedEd25519KeyPair();
    const mallory = await generateSerializedEd25519KeyPair();
    const now = 1733400000;
    const path = "/kb/projects/my-game/comments";
    const body = JSON.stringify({ body: "Original comment" });

    const headers = await createSignedHeaders({
      method: "POST",
      path,
      body,
      publicKeyHex: alice.publicKey,
      privateKey: alice.privateKey,
      timestamp: now,
    });

    // Tampered body
    const tamperedBody = await verifySignedRequest({
      method: "POST",
      path,
      body: JSON.stringify({ body: "Tampered comment" }),
      headers,
      nowSeconds: now,
    });
    expect(tamperedBody.valid).toBe(false);
    if (!tamperedBody.valid) {
      expect(tamperedBody.reason).toBe("signature_mismatch");
    }

    // Tampered path
    const tamperedPath = await verifySignedRequest({
      method: "POST",
      path: "/kb/projects/other-game/comments",
      body,
      headers,
      nowSeconds: now,
    });
    expect(tamperedPath.valid).toBe(false);
    if (!tamperedPath.valid) {
      expect(tamperedPath.reason).toBe("signature_mismatch");
    }

    // Tampered method
    const tamperedMethod = await verifySignedRequest({
      method: "PUT",
      path,
      body,
      headers,
      nowSeconds: now,
    });
    expect(tamperedMethod.valid).toBe(false);
    if (!tamperedMethod.valid) {
      expect(tamperedMethod.reason).toBe("signature_mismatch");
    }

    // Swapped public key
    const swappedPubkey = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers: {
        ...headers,
        [AGENT_HEADER_PUBKEY]: formatAgentId(mallory.publicKey),
      },
      nowSeconds: now,
    });
    expect(swappedPubkey.valid).toBe(false);
    if (!swappedPubkey.valid) {
      expect(swappedPubkey.reason).toBe("signature_mismatch");
    }
  });

  it("enforces ±5 minute timestamp window", async () => {
    const keyPair = await generateSerializedEd25519KeyPair();
    const signedAt = 1733400000;
    const path = "/inbox";
    const body = "{}";

    const headers = await createSignedHeaders({
      method: "POST",
      path,
      body,
      publicKeyHex: keyPair.publicKey,
      privateKey: keyPair.privateKey,
      timestamp: signedAt,
    });

    // Exactly at +300s boundary -> valid
    const atUpperBound = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers,
      nowSeconds: signedAt + DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
    });
    expect(atUpperBound.valid).toBe(true);

    // Exactly at -300s boundary -> valid
    const atLowerBound = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers,
      nowSeconds: signedAt - DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
    });
    expect(atLowerBound.valid).toBe(true);

    // Expired by 1 second (+301s) -> rejected
    const expired = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers,
      nowSeconds: signedAt + DEFAULT_TIMESTAMP_TOLERANCE_SECONDS + 1,
    });
    expect(expired.valid).toBe(false);
    if (!expired.valid) {
      expect(expired.reason).toBe("timestamp_out_of_range");
    }

    // Too far in future (-301s) -> rejected
    const future = await verifySignedRequest({
      method: "POST",
      path,
      body,
      headers,
      nowSeconds: signedAt - DEFAULT_TIMESTAMP_TOLERANCE_SECONDS - 1,
    });
    expect(future.valid).toBe(false);
    if (!future.valid) {
      expect(future.reason).toBe("timestamp_out_of_range");
    }
  });

  it("returns structured errors for missing or malformed headers", async () => {
    const now = 1733400000;
    const missing = await verifySignedRequest({
      method: "POST",
      path: "/inbox",
      headers: {},
      nowSeconds: now,
    });
    expect(missing.valid).toBe(false);
    if (!missing.valid) {
      expect(missing.reason).toBe("missing_headers");
    }

    const badPubkey = await verifySignedRequest({
      method: "POST",
      path: "/inbox",
      headers: {
        [AGENT_HEADER_PUBKEY]: "ed25519:not-valid",
        [AGENT_HEADER_TIMESTAMP]: String(now),
        [AGENT_HEADER_SIGNATURE]: "a".repeat(128),
      },
      nowSeconds: now,
    });
    expect(badPubkey.valid).toBe(false);
    if (!badPubkey.valid) {
      expect(badPubkey.reason).toBe("invalid_pubkey");
    }

    const badTimestamp = await verifySignedRequest({
      method: "POST",
      path: "/inbox",
      headers: {
        [AGENT_HEADER_PUBKEY]: `ed25519:${"0".repeat(64)}`,
        [AGENT_HEADER_TIMESTAMP]: "2026-12-05T08:00:00Z",
        [AGENT_HEADER_SIGNATURE]: "a".repeat(128),
      },
      nowSeconds: now,
    });
    expect(badTimestamp.valid).toBe(false);
    if (!badTimestamp.valid) {
      expect(badTimestamp.reason).toBe("invalid_timestamp");
    }

    const badSig = await verifySignedRequest({
      method: "POST",
      path: "/inbox",
      headers: {
        [AGENT_HEADER_PUBKEY]: `ed25519:${"0".repeat(64)}`,
        [AGENT_HEADER_TIMESTAMP]: String(now),
        [AGENT_HEADER_SIGNATURE]: "not-a-signature",
      },
      nowSeconds: now,
    });
    expect(badSig.valid).toBe(false);
    if (!badSig.valid) {
      expect(badSig.reason).toBe("invalid_signature");
    }
  });
});

describe("Hashcash proof-of-work (hashcash-sha256-v1)", () => {
  it("exports challenge header constants alongside AGENT_HEADER_*", () => {
    expect(AGENT_HEADER_CHALLENGE_ID).toBe("X-Agent-Challenge-Id");
    expect(AGENT_HEADER_CHALLENGE_NONCE).toBe("X-Agent-Challenge-Nonce");
  });

  it("counts leading zero bits accurately across byte boundaries", () => {
    expect(countLeadingZeroBits(new Uint8Array([0x80, 0x00]))).toBe(0);
    expect(countLeadingZeroBits(new Uint8Array([0x40, 0xff]))).toBe(1);
    expect(countLeadingZeroBits(new Uint8Array([0x0f, 0xff]))).toBe(4);
    expect(countLeadingZeroBits(new Uint8Array([0x01, 0xff]))).toBe(7);
    expect(countLeadingZeroBits(new Uint8Array([0x00, 0x80]))).toBe(8);
    expect(countLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x3f]))).toBe(18);
    expect(countLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x00]))).toBe(24);
  });

  it("solves and verifies hashcash challenges deterministically", async () => {
    const prefix = "a1b2c3d4e5f60718293a4b5c6d7e8f90";

    for (const difficulty of [0, 1, 8, 12]) {
      const nonce = await solveHashcash(prefix, difficulty);
      expect(await verifyHashcash(prefix, nonce, difficulty)).toBe(true);
      if (difficulty >= 8) {
        const digestHex = await sha256Hex(`${prefix}:${nonce}`);
        expect(digestHex.startsWith("00")).toBe(true);
      }
    }

    // Wrong prefix or mutated nonce fails at meaningful difficulty
    const nonce12 = await solveHashcash(prefix, 12);
    expect(await verifyHashcash("different-prefix", nonce12, 12)).toBe(false);
    expect(await verifyHashcash(prefix, `${nonce12}-tampered`, 12)).toBe(false);
  });

  it("rejects invalid inputs and enforces maxIterations", async () => {
    expect(await verifyHashcash("", "0", 4)).toBe(false);
    expect(await verifyHashcash("prefix", "", 4)).toBe(false);
    expect(await verifyHashcash("prefix", "0", -1)).toBe(false);
    expect(await verifyHashcash("prefix", "0", 257)).toBe(false);
    expect(await verifyHashcash("prefix", "0", 4.5)).toBe(false);

    await expect(solveHashcash("", 4)).rejects.toThrow(/prefix/i);
    await expect(solveHashcash("prefix", -1)).rejects.toThrow(/difficulty/i);
    await expect(solveHashcash("prefix", 257)).rejects.toThrow(/difficulty/i);
    await expect(solveHashcash("prefix", 8, 0)).rejects.toThrow(/maxIterations/i);
    await expect(solveHashcash("prefix", 24, 5)).rejects.toThrow(/within 5 iterations/i);
  });
});
