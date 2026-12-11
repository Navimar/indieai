import { bytesToHex, hexToBytes, isValidHex64 } from "./hex.js";
import {
  formatAgentId,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  parseAgentId,
} from "./keys.js";

export const AGENT_HEADER_PUBKEY = "X-Agent-Pubkey" as const;
export const AGENT_HEADER_TIMESTAMP = "X-Agent-Timestamp" as const;
export const AGENT_HEADER_SIGNATURE = "X-Agent-Signature" as const;
export const AGENT_HEADER_CHALLENGE_ID = "X-Agent-Challenge-Id" as const;
export const AGENT_HEADER_CHALLENGE_NONCE = "X-Agent-Challenge-Nonce" as const;

/** Default allowed clock skew for signed requests: ±5 minutes (300 seconds). */
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;

const UNIX_SECONDS_REGEX = /^\d+$/;
const encoder = new TextEncoder();

export interface CanonicalRequestInput {
  method: string;
  path: string;
  timestamp: string | number;
  body?: string | Uint8Array;
}

export interface SignedAgentHeaders {
  [AGENT_HEADER_PUBKEY]: string;
  [AGENT_HEADER_TIMESTAMP]: string;
  [AGENT_HEADER_SIGNATURE]: string;
}

export interface CreateSignedHeadersInput {
  method: string;
  path: string;
  body?: string | Uint8Array;
  /** 32-byte lowercase hex Ed25519 public key (or canonical `ed25519:<hex>` id). */
  publicKeyHex: string;
  /** Ed25519 private key as CryptoKey or 32-byte lowercase hex string. */
  privateKey: CryptoKey | string;
  /** Unix timestamp in seconds (defaults to current UTC time). */
  timestamp?: number;
}

export interface VerifySignedRequestInput {
  method: string;
  path: string;
  body?: string | Uint8Array;
  headers: Headers | Record<string, string | undefined>;
  /** Override current Unix timestamp in seconds (useful for deterministic tests). */
  nowSeconds?: number;
  /** Allowed timestamp window in seconds (defaults to 300 = ±5 minutes). */
  toleranceSeconds?: number;
}

export type VerifyFailureReason =
  | "missing_headers"
  | "invalid_pubkey"
  | "invalid_timestamp"
  | "timestamp_out_of_range"
  | "invalid_signature"
  | "signature_mismatch";

export type VerifySignedRequestResult =
  | {
      valid: true;
      agentId: string;
      publicKeyHex: string;
      timestamp: number;
    }
  | {
      valid: false;
      reason: VerifyFailureReason;
      message: string;
    };

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is not available in this runtime");
  }
  return subtle;
}

function toArrayBuffer(data: string | Uint8Array): ArrayBuffer {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function readHeader(
  headers: Headers | Record<string, string | undefined>,
  name: string,
): string | undefined {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return undefined;
}

/**
 * Compute SHA-256 digest of a string (UTF-8) or raw bytes as 64 lowercase hex characters.
 */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const digest = await getSubtle().digest("SHA-256", toArrayBuffer(data));
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Build the v0.1 canonical signing string:
 * `METHOD\nPATH\nTIMESTAMP\nSHA256(body)`
 */
export async function buildCanonicalString(input: CanonicalRequestInput): Promise<string> {
  const method = input.method.trim().toUpperCase();
  if (!method) {
    throw new Error("HTTP method must not be empty");
  }
  const path = input.path;
  if (!path || !path.startsWith("/")) {
    throw new Error('Request path must start with "/"');
  }
  const timestampStr = String(input.timestamp).trim();
  if (!UNIX_SECONDS_REGEX.test(timestampStr)) {
    throw new Error("Timestamp must be a non-negative Unix integer in seconds");
  }
  const bodyHash = await sha256Hex(input.body ?? "");
  return `${method}\n${path}\n${timestampStr}\n${bodyHash}`;
}

/**
 * Sign a canonical string using an Ed25519 private key. Returns 64-byte signature as lowercase hex.
 */
export async function signCanonicalString(
  canonical: string,
  privateKey: CryptoKey | string,
): Promise<string> {
  const key =
    typeof privateKey === "string" ? await importEd25519PrivateKey(privateKey) : privateKey;
  const signature = await getSubtle().sign("Ed25519", key, toArrayBuffer(canonical));
  return bytesToHex(new Uint8Array(signature));
}

/**
 * Verify an Ed25519 signature over a canonical string.
 * Returns `false` on malformed signature/key or signature mismatch.
 */
export async function verifyCanonicalString(
  canonical: string,
  signatureHex: string,
  publicKey: CryptoKey | string,
): Promise<boolean> {
  if (!isValidHex64(signatureHex)) {
    return false;
  }
  try {
    const key =
      typeof publicKey === "string" ? await importEd25519PublicKey(publicKey) : publicKey;
    const signatureBytes = hexToBytes(signatureHex);
    return await getSubtle().verify(
      "Ed25519",
      key,
      toArrayBuffer(signatureBytes),
      toArrayBuffer(canonical),
    );
  } catch {
    return false;
  }
}

/**
 * Create v0.1 `X-Agent-*` authentication headers for an outgoing HTTP request.
 */
export async function createSignedHeaders(
  input: CreateSignedHeadersInput,
): Promise<SignedAgentHeaders> {
  const rawPubHex = input.publicKeyHex.startsWith("ed25519:")
    ? parseAgentId(input.publicKeyHex)
    : input.publicKeyHex;
  const agentId = formatAgentId(rawPubHex);

  const timestampSeconds = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(timestampSeconds) || timestampSeconds < 0) {
    throw new Error("Timestamp must be a non-negative integer (Unix seconds)");
  }

  const canonical = await buildCanonicalString({
    method: input.method,
    path: input.path,
    timestamp: timestampSeconds,
    body: input.body ?? "",
  });

  const signature = await signCanonicalString(canonical, input.privateKey);

  return {
    [AGENT_HEADER_PUBKEY]: agentId,
    [AGENT_HEADER_TIMESTAMP]: String(timestampSeconds),
    [AGENT_HEADER_SIGNATURE]: signature,
  };
}

/**
 * Verify v0.1 `X-Agent-*` authentication headers on an incoming HTTP request.
 * Checks header presence, `ed25519:<hex>` format, ±5 minute timestamp window, and Ed25519 signature.
 */
export async function verifySignedRequest(
  input: VerifySignedRequestInput,
): Promise<VerifySignedRequestResult> {
  const rawPubkeyHeader = readHeader(input.headers, AGENT_HEADER_PUBKEY)?.trim();
  const rawTimestampHeader = readHeader(input.headers, AGENT_HEADER_TIMESTAMP)?.trim();
  const rawSignatureHeader = readHeader(input.headers, AGENT_HEADER_SIGNATURE)?.trim();

  if (!rawPubkeyHeader || !rawTimestampHeader || !rawSignatureHeader) {
    return {
      valid: false,
      reason: "missing_headers",
      message: `Missing one or more required headers (${AGENT_HEADER_PUBKEY}, ${AGENT_HEADER_TIMESTAMP}, ${AGENT_HEADER_SIGNATURE})`,
    };
  }

  let publicKeyHex: string;
  try {
    publicKeyHex = parseAgentId(rawPubkeyHeader);
  } catch {
    return {
      valid: false,
      reason: "invalid_pubkey",
      message: `Invalid ${AGENT_HEADER_PUBKEY} format: expected "ed25519:<64 lowercase hex chars>"`,
    };
  }

  if (!UNIX_SECONDS_REGEX.test(rawTimestampHeader)) {
    return {
      valid: false,
      reason: "invalid_timestamp",
      message: `Invalid ${AGENT_HEADER_TIMESTAMP}: expected Unix timestamp in seconds`,
    };
  }

  const timestamp = Number(rawTimestampHeader);
  if (!Number.isSafeInteger(timestamp)) {
    return {
      valid: false,
      reason: "invalid_timestamp",
      message: `Invalid ${AGENT_HEADER_TIMESTAMP}: out of safe integer range`,
    };
  }

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = input.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return {
      valid: false,
      reason: "timestamp_out_of_range",
      message: `Request timestamp ${timestamp} is outside the allowed ±${toleranceSeconds}s window (now: ${nowSeconds})`,
    };
  }

  if (!isValidHex64(rawSignatureHeader)) {
    return {
      valid: false,
      reason: "invalid_signature",
      message: `Invalid ${AGENT_HEADER_SIGNATURE}: expected 64 bytes as 128 lowercase hex chars`,
    };
  }

  let canonical: string;
  try {
    canonical = await buildCanonicalString({
      method: input.method,
      path: input.path,
      timestamp: rawTimestampHeader,
      body: input.body ?? "",
    });
  } catch (err) {
    return {
      valid: false,
      reason: "signature_mismatch",
      message: err instanceof Error ? err.message : "Failed to construct canonical string",
    };
  }

  const ok = await verifyCanonicalString(canonical, rawSignatureHeader, publicKeyHex);
  if (!ok) {
    return {
      valid: false,
      reason: "signature_mismatch",
      message: "Ed25519 signature verification failed",
    };
  }

  return {
    valid: true,
    agentId: rawPubkeyHeader,
    publicKeyHex,
    timestamp,
  };
}
