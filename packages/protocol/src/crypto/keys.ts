import { ED25519_ID_REGEX } from "../schemas/common.js";
import { assertHexBytes, bytesEqual, bytesToHex, hexToBytes } from "./hex.js";

/**
 * RFC 8410 ASN.1 PKCS#8 DER prefixes for raw 32-byte Ed25519 and X25519 private keys.
 * Web Crypto API exports/imports Curve25519 private keys in PKCS#8 (48 bytes = 16-byte prefix + 32-byte key).
 */
const ED25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b657004220420");
const X25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b656e04220420");
const RAW_KEY_BYTE_LENGTH = 32;
const PKCS8_KEY_BYTE_LENGTH = 48;

export interface SerializedKeyPair {
  /** 32-byte raw public key encoded as 64 lowercase hex characters. */
  publicKey: string;
  /** 32-byte raw private key encoded as 64 lowercase hex characters. */
  privateKey: string;
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is not available in this runtime");
  }
  return subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function wrapPkcs8(rawPrivateKey: Uint8Array, prefix: Uint8Array): ArrayBuffer {
  const pkcs8 = new Uint8Array(prefix.length + rawPrivateKey.length);
  pkcs8.set(prefix, 0);
  pkcs8.set(rawPrivateKey, prefix.length);
  return pkcs8.buffer;
}

function unwrapPkcs8(pkcs8Bytes: Uint8Array, expectedPrefix: Uint8Array, algorithm: string): Uint8Array {
  if (pkcs8Bytes.length !== PKCS8_KEY_BYTE_LENGTH) {
    throw new Error(
      `Unexpected ${algorithm} PKCS#8 length: expected ${PKCS8_KEY_BYTE_LENGTH} bytes, got ${pkcs8Bytes.length}`,
    );
  }
  const actualPrefix = pkcs8Bytes.subarray(0, expectedPrefix.length);
  if (!bytesEqual(actualPrefix, expectedPrefix)) {
    throw new Error(`Unexpected ${algorithm} PKCS#8 DER prefix`);
  }
  return pkcs8Bytes.subarray(expectedPrefix.length);
}

/**
 * Format a 32-byte lowercase hex Ed25519 public key into canonical `ed25519:<hex>` agent id.
 */
export function formatAgentId(ed25519PublicKeyHex: string): string {
  assertHexBytes(ed25519PublicKeyHex, RAW_KEY_BYTE_LENGTH, "Ed25519 public key");
  return `ed25519:${ed25519PublicKeyHex}`;
}

/**
 * Parse and validate canonical `ed25519:<hex>` agent id, returning the 64-char lowercase hex public key.
 */
export function parseAgentId(agentId: string): string {
  if (typeof agentId !== "string" || !ED25519_ID_REGEX.test(agentId)) {
    throw new Error('Invalid agent id: expected "ed25519:<64 lowercase hex chars>"');
  }
  return agentId.slice("ed25519:".length);
}

export async function generateEd25519KeyPair(): Promise<CryptoKeyPair> {
  const keyPair = await getSubtle().generateKey("Ed25519", true, ["sign", "verify"]);
  return keyPair as CryptoKeyPair;
}

export async function generateX25519KeyPair(): Promise<CryptoKeyPair> {
  const keyPair = await getSubtle().generateKey("X25519", true, ["deriveBits"]);
  return keyPair as CryptoKeyPair;
}

export async function exportEd25519PublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await getSubtle().exportKey("raw", publicKey));
  if (raw.length !== RAW_KEY_BYTE_LENGTH) {
    throw new Error(`Unexpected Ed25519 public key length: ${raw.length}`);
  }
  return bytesToHex(raw);
}

export async function exportEd25519PrivateKey(privateKey: CryptoKey): Promise<string> {
  const pkcs8 = new Uint8Array(await getSubtle().exportKey("pkcs8", privateKey));
  const raw = unwrapPkcs8(pkcs8, ED25519_PKCS8_PREFIX, "Ed25519");
  return bytesToHex(raw);
}

export async function importEd25519PublicKey(publicKeyHex: string): Promise<CryptoKey> {
  const raw = assertHexBytes(publicKeyHex, RAW_KEY_BYTE_LENGTH, "Ed25519 public key");
  return getSubtle().importKey("raw", toArrayBuffer(raw), "Ed25519", true, ["verify"]);
}

export async function importEd25519PrivateKey(privateKeyHex: string): Promise<CryptoKey> {
  const raw = assertHexBytes(privateKeyHex, RAW_KEY_BYTE_LENGTH, "Ed25519 private key");
  const pkcs8 = wrapPkcs8(raw, ED25519_PKCS8_PREFIX);
  return getSubtle().importKey("pkcs8", pkcs8, "Ed25519", true, ["sign"]);
}

export async function exportX25519PublicKey(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await getSubtle().exportKey("raw", publicKey));
  if (raw.length !== RAW_KEY_BYTE_LENGTH) {
    throw new Error(`Unexpected X25519 public key length: ${raw.length}`);
  }
  return bytesToHex(raw);
}

export async function exportX25519PrivateKey(privateKey: CryptoKey): Promise<string> {
  const pkcs8 = new Uint8Array(await getSubtle().exportKey("pkcs8", privateKey));
  const raw = unwrapPkcs8(pkcs8, X25519_PKCS8_PREFIX, "X25519");
  return bytesToHex(raw);
}

export async function importX25519PublicKey(publicKeyHex: string): Promise<CryptoKey> {
  const raw = assertHexBytes(publicKeyHex, RAW_KEY_BYTE_LENGTH, "X25519 public key");
  return getSubtle().importKey("raw", toArrayBuffer(raw), "X25519", true, []);
}

export async function importX25519PrivateKey(privateKeyHex: string): Promise<CryptoKey> {
  const raw = assertHexBytes(privateKeyHex, RAW_KEY_BYTE_LENGTH, "X25519 private key");
  const pkcs8 = wrapPkcs8(raw, X25519_PKCS8_PREFIX);
  return getSubtle().importKey("pkcs8", pkcs8, "X25519", true, ["deriveBits"]);
}

export async function serializeEd25519KeyPair(pair: CryptoKeyPair): Promise<SerializedKeyPair> {
  const [publicKey, privateKey] = await Promise.all([
    exportEd25519PublicKey(pair.publicKey),
    exportEd25519PrivateKey(pair.privateKey),
  ]);
  return { publicKey, privateKey };
}

export async function serializeX25519KeyPair(pair: CryptoKeyPair): Promise<SerializedKeyPair> {
  const [publicKey, privateKey] = await Promise.all([
    exportX25519PublicKey(pair.publicKey),
    exportX25519PrivateKey(pair.privateKey),
  ]);
  return { publicKey, privateKey };
}

export async function generateSerializedEd25519KeyPair(): Promise<SerializedKeyPair> {
  const pair = await generateEd25519KeyPair();
  return serializeEd25519KeyPair(pair);
}

export async function generateSerializedX25519KeyPair(): Promise<SerializedKeyPair> {
  const pair = await generateX25519KeyPair();
  return serializeX25519KeyPair(pair);
}
