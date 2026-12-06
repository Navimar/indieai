import { HEX_32_REGEX, HEX_64_REGEX } from "../schemas/common.js";

const HEX_LOWER_REGEX = /^[0-9a-f]*$/;

/**
 * Encode raw bytes to lowercase hexadecimal string.
 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Decode a strict lowercase hexadecimal string into raw bytes.
 * Rejects uppercase characters, non-hex characters, and odd lengths.
 */
export function hexToBytes(hex: string): Uint8Array {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !HEX_LOWER_REGEX.test(hex)) {
    throw new Error("Invalid lowercase hexadecimal string");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Decode a strict lowercase hex string and assert its exact byte length.
 */
export function assertHexBytes(
  hex: string,
  expectedByteLength: number,
  label = "hex value",
): Uint8Array {
  if (typeof hex !== "string" || hex.length !== expectedByteLength * 2) {
    throw new Error(
      `Invalid ${label}: expected ${expectedByteLength} bytes (${expectedByteLength * 2} lowercase hex chars)`,
    );
  }
  return hexToBytes(hex);
}

export function isValidHex32(value: string): boolean {
  return HEX_32_REGEX.test(value);
}

export function isValidHex64(value: string): boolean {
  return HEX_64_REGEX.test(value);
}

/**
 * Compare two byte arrays in constant time.
 */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}
