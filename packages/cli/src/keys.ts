import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  Ed25519IdSchema,
  Hex32Schema,
  formatAgentId,
  generateSerializedEd25519KeyPair,
  generateSerializedX25519KeyPair,
  type SerializedKeyPair,
} from "@agentroll/protocol";

export const KEYS_DIR_NAME = ".keys";
export const ED25519_KEY_FILE = "ed25519.json";
export const X25519_KEY_FILE = "x25519.json";

export interface NodeKeyBundle {
  id: string;
  ed25519: SerializedKeyPair;
  x25519: SerializedKeyPair;
}

export function getKeysDir(nodeDir: string): string {
  return path.join(nodeDir, KEYS_DIR_NAME);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEd25519Record(raw: unknown): { id: string; keyPair: SerializedKeyPair } {
  if (!isPlainRecord(raw)) {
    throw new Error("expected a JSON object");
  }
  if (raw.algorithm !== "ed25519") {
    throw new Error('algorithm must be "ed25519"');
  }
  const pub = Hex32Schema.safeParse(raw.publicKey);
  if (!pub.success) {
    throw new Error(`publicKey: ${pub.error.issues[0]?.message ?? "invalid"}`);
  }
  const priv = Hex32Schema.safeParse(raw.privateKey);
  if (!priv.success) {
    throw new Error(`privateKey: ${priv.error.issues[0]?.message ?? "invalid"}`);
  }
  const id = Ed25519IdSchema.safeParse(raw.id);
  if (!id.success) {
    throw new Error(`id: ${id.error.issues[0]?.message ?? "invalid"}`);
  }
  const expectedId = formatAgentId(pub.data);
  if (id.data !== expectedId) {
    throw new Error(`id mismatch: expected "${expectedId}"`);
  }
  return {
    id: id.data,
    keyPair: { publicKey: pub.data, privateKey: priv.data },
  };
}

function validateX25519Record(raw: unknown): SerializedKeyPair {
  if (!isPlainRecord(raw)) {
    throw new Error("expected a JSON object");
  }
  if (raw.algorithm !== "x25519") {
    throw new Error('algorithm must be "x25519"');
  }
  const pub = Hex32Schema.safeParse(raw.publicKey);
  if (!pub.success) {
    throw new Error(`publicKey: ${pub.error.issues[0]?.message ?? "invalid"}`);
  }
  const priv = Hex32Schema.safeParse(raw.privateKey);
  if (!priv.success) {
    throw new Error(`privateKey: ${priv.error.issues[0]?.message ?? "invalid"}`);
  }
  return { publicKey: pub.data, privateKey: priv.data };
}

export async function generateAndSaveNodeKeys(nodeDir: string): Promise<NodeKeyBundle> {
  const [ed25519, x25519] = await Promise.all([
    generateSerializedEd25519KeyPair(),
    generateSerializedX25519KeyPair(),
  ]);

  const id = formatAgentId(ed25519.publicKey);
  const keysDir = getKeysDir(nodeDir);
  await mkdir(keysDir, { recursive: true, mode: 0o700 });
  await chmod(keysDir, 0o700).catch(() => {});

  const edPath = path.join(keysDir, ED25519_KEY_FILE);
  const xPath = path.join(keysDir, X25519_KEY_FILE);

  const edRecord = {
    algorithm: "ed25519" as const,
    id,
    publicKey: ed25519.publicKey,
    privateKey: ed25519.privateKey,
  };
  const xRecord = {
    algorithm: "x25519" as const,
    publicKey: x25519.publicKey,
    privateKey: x25519.privateKey,
  };

  await Promise.all([
    writeFile(edPath, `${JSON.stringify(edRecord, null, 2)}\n`, { mode: 0o600 }),
    writeFile(xPath, `${JSON.stringify(xRecord, null, 2)}\n`, { mode: 0o600 }),
  ]);

  await Promise.all([
    chmod(edPath, 0o600).catch(() => {}),
    chmod(xPath, 0o600).catch(() => {}),
  ]);

  return { id, ed25519, x25519 };
}

export async function loadNodeKeys(nodeDir: string): Promise<NodeKeyBundle> {
  const keysDir = getKeysDir(nodeDir);
  const edPath = path.join(keysDir, ED25519_KEY_FILE);
  const xPath = path.join(keysDir, X25519_KEY_FILE);

  let edRaw: string;
  let xRaw: string;
  try {
    [edRaw, xRaw] = await Promise.all([
      readFile(edPath, "utf8"),
      readFile(xPath, "utf8"),
    ]);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to read node keys in ${KEYS_DIR_NAME}/ (run "agentroll init" first): ${reason}`,
    );
  }

  let edJson: unknown;
  let xJson: unknown;
  try {
    edJson = JSON.parse(edRaw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${KEYS_DIR_NAME}/${ED25519_KEY_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    xJson = JSON.parse(xRaw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in ${KEYS_DIR_NAME}/${X25519_KEY_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let ed: { id: string; keyPair: SerializedKeyPair };
  try {
    ed = validateEd25519Record(edJson);
  } catch (err) {
    throw new Error(
      `Invalid ${KEYS_DIR_NAME}/${ED25519_KEY_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let x25519: SerializedKeyPair;
  try {
    x25519 = validateX25519Record(xJson);
  } catch (err) {
    throw new Error(
      `Invalid ${KEYS_DIR_NAME}/${X25519_KEY_FILE}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return {
    id: ed.id,
    ed25519: ed.keyPair,
    x25519,
  };
}
