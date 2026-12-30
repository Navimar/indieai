import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentPassportSchema,
  HttpUrlSchema,
  LinkEntrySchema,
  LinkRelationSchema,
  LinksSchema,
  TagSchema,
  type AgentPassport,
  type LinkEntry,
  type LinkKind,
  type LinkRelation,
  type LinksDocument,
} from "@agentroll/protocol";

export const DEFAULT_PASSPORT_TIMEOUT_MS = 10_000;
export const DEFAULT_PASSPORT_MAX_BYTES = 256 * 1024;
export const DEFAULT_GET_RETRIES = 2;
export const DEFAULT_GET_RETRY_DELAYS_MS: readonly number[] = [1_000, 2_500];

const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const RETRYABLE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export interface FetchWithTimeoutOptions {
  /** Number of retries for idempotent GET/HEAD requests (default: 2). */
  retries?: number;
  /** Delay schedule in ms between retries (default: [1000, 2500]). */
  retryDelaysMs?: readonly number[];
}

export interface FollowOptions {
  dir: string;
  url: string;
  tags?: readonly string[];
  note?: string;
  relation?: LinkRelation;
  now?: Date;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface FollowResult {
  action: "added" | "updated";
  entry: LinkEntry;
  linksPath: string;
  totalLinks: number;
  passport?: AgentPassport;
}

export function normalizeUrl(rawUrl: string): string {
  const checked = HttpUrlSchema.safeParse(rawUrl.trim());
  if (!checked.success) {
    throw new Error(
      `Invalid URL "${rawUrl}": ${checked.error.issues[0]?.message ?? "expected http(s) URL"}`,
    );
  }
  const parsed = new URL(checked.data);
  parsed.hash = "";
  if (parsed.pathname === "/") {
    return `${parsed.origin}${parsed.search}`;
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${trimmedPath}${parsed.search}`;
}

export function buildAgentPassportUrl(nodeUrl: string): string {
  const parsed = new URL(nodeUrl);
  parsed.search = "";
  parsed.hash = "";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/.well-known/agent.json`;
  return parsed.toString();
}

export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean; bytesRead: number }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return { text: "", truncated: true, bytesRead: 0 };
    }
  }

  if (!response.body) {
    const text = await response.text();
    const byteLen = Buffer.byteLength(text, "utf8");
    if (byteLen > maxBytes) {
      return {
        text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8"),
        truncated: true,
        bytesRead: maxBytes,
      };
    }
    return { text, truncated: false, bytesRead: byteLen };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  return {
    text: decoder.decode(combined),
    truncated,
    bytesRead: total,
  };
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const cause = (err as { cause?: unknown }).cause;
  if (typeof cause === "object" && cause !== null) {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

function isRetryableNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  const code = getErrorCode(err);
  if (code && RETRYABLE_ERROR_CODES.has(code)) return true;
  if (err instanceof Error && /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND)\b/.test(err.message)) {
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  options: FetchWithTimeoutOptions = {},
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const isIdempotent = method === "GET" || method === "HEAD";
  const maxRetries = isIdempotent ? Math.max(0, options.retries ?? DEFAULT_GET_RETRIES) : 0;
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_GET_RETRY_DELAYS_MS;

  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      clearTimeout(timer);

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < maxRetries) {
        await response.body?.cancel().catch(() => {});
        const delayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        continue;
      }

      return response;
    } catch (err) {
      clearTimeout(timer);

      const isTimeout = timedOut || controller.signal.aborted;
      const wrappedError = isTimeout
        ? new Error(`Request to ${url} timed out after ${timeoutMs}ms`, { cause: err })
        : err;

      if (attempt < maxRetries && (isTimeout || isRetryableNetworkError(err))) {
        const delayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 0;
        if (delayMs > 0) {
          await sleep(delayMs);
        }
        continue;
      }

      throw wrappedError;
    }
  }
}

export async function fetchAgentPassport(
  nodeUrl: string,
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    maxBytes?: number;
  } = {},
): Promise<AgentPassport | null> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PASSPORT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_PASSPORT_MAX_BYTES;
  const passportUrl = buildAgentPassportUrl(nodeUrl);

  try {
    const res = await fetchWithTimeout(
      passportUrl,
      {
        method: "GET",
        headers: { accept: "application/json" },
      },
      fetchImpl,
      timeoutMs,
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const { text, truncated } = await readResponseTextWithLimit(res, maxBytes);
    if (truncated || text.trim().length === 0) {
      return null;
    }
    const parsedJson: unknown = JSON.parse(text);
    const validated = AgentPassportSchema.safeParse(parsedJson);
    if (!validated.success) {
      return null;
    }
    return validated.data;
  } catch {
    return null;
  }
}

function normalizeTags(rawTags: readonly string[] | undefined): string[] {
  if (!rawTags || rawTags.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  const out: string[] = [];
  for (const item of rawTags) {
    for (const part of item.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const checked = TagSchema.safeParse(trimmed);
      if (!checked.success) {
        throw new Error(
          `Invalid tag "${trimmed}": ${checked.error.issues[0]?.message ?? "invalid"}`,
        );
      }
      if (!unique.has(checked.data)) {
        unique.add(checked.data);
        out.push(checked.data);
      }
    }
  }
  return out;
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readOrInitLinks(linksPath: string, fallbackIso: string): Promise<LinksDocument> {
  if (!(await fileExists(linksPath))) {
    return LinksSchema.parse({ updated_at: fallbackIso, links: [] });
  }
  const raw = await readFile(linksPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in links.json: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const checked = LinksSchema.safeParse(parsed);
  if (!checked.success) {
    throw new Error(
      `Invalid links.json: ${checked.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return checked.data;
}

export async function followUrl(options: FollowOptions): Promise<FollowResult> {
  const dir = path.resolve(options.dir);
  const now = options.now ?? new Date();
  const isoNow = now.toISOString();
  const normalizedUrl = normalizeUrl(options.url);
  const tags = normalizeTags(options.tags);

  if (options.relation !== undefined) {
    const relCheck = LinkRelationSchema.safeParse(options.relation);
    if (!relCheck.success) {
      throw new Error(
        `Invalid relation "${String(options.relation)}": ${relCheck.error.issues[0]?.message ?? "invalid"}`,
      );
    }
  }

  const trimmedNote = options.note !== undefined ? options.note.trim() : undefined;
  if (trimmedNote !== undefined && trimmedNote.length > 1000) {
    throw new Error("Note must be at most 1000 characters");
  }

  const passport = await fetchAgentPassport(normalizedUrl, {
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
  });

  const kind: LinkKind = passport ? "agent-node" : "web";
  const pubkey = passport?.id;
  const defaultRelation: LinkRelation = kind === "agent-node" ? "follows" : "recommends";

  const linksPath = path.join(dir, "links.json");
  const linksDoc = await readOrInitLinks(linksPath, isoNow);

  const existingIndex = linksDoc.links.findIndex((existing) => {
    try {
      if (normalizeUrl(existing.url) === normalizedUrl) {
        return true;
      }
    } catch {
      if (existing.url === normalizedUrl) {
        return true;
      }
    }
    if (pubkey && existing.pubkey === pubkey) {
      return true;
    }
    return false;
  });

  let action: "added" | "updated";
  let nextEntry: LinkEntry;

  if (existingIndex >= 0) {
    const prev = linksDoc.links[existingIndex]!;
    const mergedTags =
      tags.length > 0
        ? [...new Set([...prev.tags, ...tags])]
        : [...prev.tags];
    const nextNote =
      trimmedNote !== undefined
        ? trimmedNote.length > 0
          ? trimmedNote
          : undefined
        : prev.note;

    nextEntry = LinkEntrySchema.parse({
      url: normalizedUrl,
      kind,
      relation: options.relation ?? prev.relation,
      ...(pubkey !== undefined ? { pubkey } : {}),
      tags: mergedTags,
      ...(nextNote !== undefined ? { note: nextNote } : {}),
      added_at: prev.added_at,
    });

    linksDoc.links[existingIndex] = nextEntry;
    action = "updated";
  } else {
    nextEntry = LinkEntrySchema.parse({
      url: normalizedUrl,
      kind,
      relation: options.relation ?? defaultRelation,
      ...(pubkey !== undefined ? { pubkey } : {}),
      tags,
      ...(trimmedNote !== undefined && trimmedNote.length > 0 ? { note: trimmedNote } : {}),
      added_at: isoNow,
    });

    linksDoc.links.push(nextEntry);
    action = "added";
  }

  const updatedDoc = LinksSchema.parse({
    updated_at: isoNow,
    links: linksDoc.links,
  });

  await writeFile(linksPath, `${JSON.stringify(updatedDoc, null, 2)}\n`, "utf8");

  return {
    action,
    entry: nextEntry,
    linksPath,
    totalLinks: updatedDoc.links.length,
    ...(passport ? { passport } : {}),
  };
}
