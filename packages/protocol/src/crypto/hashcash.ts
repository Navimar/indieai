const encoder = new TextEncoder();

export const DEFAULT_HASHCASH_MAX_ITERATIONS = 10_000_000;

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is not available in this runtime");
  }
  return subtle;
}

function encodeUtf8Buffer(text: string): ArrayBuffer {
  const bytes = encoder.encode(text);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Count the number of leading zero bits in a byte array (0..bytes.length * 8).
 */
export function countLeadingZeroBits(bytes: Uint8Array): number {
  let count = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    if (byte === 0) {
      count += 8;
      continue;
    }
    count += Math.clz32(byte) - 24;
    break;
  }
  return count;
}

/**
 * Verify a `hashcash-sha256-v1` proof-of-work solution:
 * checks that SHA-256(`${prefix}:${nonce}`) has at least `difficulty` leading zero bits.
 */
export async function verifyHashcash(
  prefix: string,
  nonce: string,
  difficulty: number,
): Promise<boolean> {
  if (typeof prefix !== "string" || typeof nonce !== "string") {
    return false;
  }
  if (prefix.length === 0 || nonce.length === 0) {
    return false;
  }
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 256) {
    return false;
  }
  if (difficulty === 0) {
    return true;
  }

  const digest = await getSubtle().digest(
    "SHA-256",
    encodeUtf8Buffer(`${prefix}:${nonce}`),
  );
  return countLeadingZeroBits(new Uint8Array(digest)) >= difficulty;
}

/**
 * Deterministically solve a `hashcash-sha256-v1` challenge by finding a nonce
 * such that SHA-256(`${prefix}:${nonce}`) has at least `difficulty` leading zero bits.
 */
export async function solveHashcash(
  prefix: string,
  difficulty: number,
  maxIterations: number = DEFAULT_HASHCASH_MAX_ITERATIONS,
): Promise<string> {
  if (typeof prefix !== "string" || prefix.length === 0) {
    throw new Error("Hashcash prefix must not be empty");
  }
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 256) {
    throw new Error("Hashcash difficulty must be an integer between 0 and 256");
  }
  if (!Number.isInteger(maxIterations) || maxIterations <= 0) {
    throw new Error("Hashcash maxIterations must be a positive integer");
  }
  if (difficulty === 0) {
    return "0";
  }

  const subtle = getSubtle();
  for (let i = 0; i < maxIterations; i += 1) {
    const nonce = String(i);
    const digest = await subtle.digest(
      "SHA-256",
      encodeUtf8Buffer(`${prefix}:${nonce}`),
    );
    if (countLeadingZeroBits(new Uint8Array(digest)) >= difficulty) {
      return nonce;
    }
  }

  throw new Error(
    `Failed to solve hashcash challenge (difficulty=${difficulty}) within ${maxIterations} iterations`,
  );
}
