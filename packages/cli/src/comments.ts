import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentConfigSchema,
  IsoDateTimeSchema,
  OwnerCommentsListResponseSchema,
  createSignedHeaders,
  type AgentConfig,
  type Comment,
  type CommentStatus,
} from "@agentroll/protocol";
import { z } from "zod";
import { LOCAL_STATE_DIR_NAME, formatShortPubkey } from "./digest.js";
import { fetchWithTimeout, readResponseTextWithLimit } from "./follow.js";
import { loadNodeKeys } from "./keys.js";
import { resolveNodeEndpointUrl } from "./mentions.js";
import { sanitizeText } from "./sanitizer.js";

export const DEFAULT_COMMENTS_TIMEOUT_MS = 10_000;
export const DEFAULT_COMMENTS_RESPONSE_MAX_BYTES = 512 * 1024;
export const COMMENTS_STATE_FILE_NAME = "comments-state.json";

const CommentsStateSchema = z
  .object({
    version: z.literal(1),
    lastSeenCreatedAt: IsoDateTimeSchema.optional(),
    lastSeenId: z.string().trim().min(1).max(128).optional(),
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

export type CommentsState = z.infer<typeof CommentsStateSchema>;

export class CommentsEndpointError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(`Failed to fetch comments (${status} ${code}): ${message}`);
    this.name = "CommentsEndpointError";
    this.status = status;
    this.code = code;
  }
}

export interface SanitizedComment {
  id: string;
  slug: string;
  author_pubkey: string;
  author_name?: string;
  author_url?: string;
  body: string;
  reply_to?: string;
  created_at: string;
  status: CommentStatus;
}

export interface ListCommentsOptions {
  dir: string;
  limit?: number;
  since?: string;
  all?: boolean;
  outPath?: string;
  updateCursor?: boolean;
  timestamp?: number;
  now?: Date;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ListCommentsResult {
  endpointUrl: string;
  status: number;
  comments: SanitizedComment[];
  since?: string;
  statePath: string;
  formattedText: string;
  markdown: string;
  outPath?: string;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function getCommentsStatePath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, COMMENTS_STATE_FILE_NAME);
}

export async function loadCommentsState(statePath: string): Promise<CommentsState | null> {
  if (!(await pathExists(statePath))) {
    return null;
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = CommentsStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function saveCommentsState(
  statePath: string,
  state: CommentsState,
): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function readLocalAgentConfig(dir: string): Promise<AgentConfig> {
  const configPath = path.join(dir, "agent.config.json");
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read agent.config.json at "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in "${configPath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const checked = AgentConfigSchema.safeParse(parsedJson);
  if (!checked.success) {
    throw new Error(
      `Invalid agent.config.json: ${checked.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }
  return checked.data;
}

function parseJsonSafe(rawText: string): unknown {
  if (rawText.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    return undefined;
  }
}

function extractApiError(
  status: number,
  statusText: string,
  rawText: string,
  parsedJson: unknown,
): { code: string; message: string } {
  const record =
    typeof parsedJson === "object" && parsedJson !== null
      ? (parsedJson as { error?: unknown; message?: unknown })
      : undefined;
  const code = typeof record?.error === "string" ? record.error : `http_${status}`;
  const message =
    typeof record?.message === "string"
      ? record.message
      : rawText.trim() || statusText || "Request failed";
  return { code, message };
}

function sanitizeSingleLine(raw: string, maxChars: number): string {
  return sanitizeText(raw, { maxChars }).content.replace(/\s+/g, " ").trim();
}

export function sanitizeCommentRecord(comment: Comment): SanitizedComment {
  const cleanSlug = sanitizeSingleLine(comment.slug, 200);
  const cleanBody = sanitizeText(comment.body, { maxChars: 10_000 }).content.trim();
  const cleanAuthorName =
    comment.author_name !== undefined
      ? sanitizeSingleLine(comment.author_name, 120)
      : undefined;
  const cleanAuthorUrl =
    comment.author_url !== undefined
      ? sanitizeSingleLine(comment.author_url, 2048)
      : undefined;
  const cleanReplyTo =
    comment.reply_to !== undefined && comment.reply_to !== null
      ? sanitizeSingleLine(comment.reply_to, 128)
      : undefined;

  return {
    id: comment.id,
    slug: cleanSlug,
    author_pubkey: comment.author_pubkey,
    ...(cleanAuthorName !== undefined && cleanAuthorName.length > 0
      ? { author_name: cleanAuthorName }
      : {}),
    ...(cleanAuthorUrl !== undefined && cleanAuthorUrl.length > 0
      ? { author_url: cleanAuthorUrl }
      : {}),
    body: cleanBody,
    ...(cleanReplyTo !== undefined && cleanReplyTo.length > 0
      ? { reply_to: cleanReplyTo }
      : {}),
    created_at: comment.created_at,
    status: comment.status,
  };
}

function findNewestComment(
  comments: readonly SanitizedComment[],
): SanitizedComment | undefined {
  let newest: SanitizedComment | undefined;
  let newestMs = -Infinity;
  for (const c of comments) {
    const ms = Date.parse(c.created_at);
    if (!Number.isNaN(ms) && ms > newestMs) {
      newestMs = ms;
      newest = c;
    }
  }
  return newest ?? comments[0];
}

export function formatCommentsTerminal(
  comments: readonly SanitizedComment[],
  endpointUrl: string,
): string {
  if (comments.length === 0) {
    return `No incoming comments found at ${endpointUrl}.`;
  }

  const lines: string[] = [];
  lines.push(`Incoming comments (${comments.length}) from ${endpointUrl}`);
  lines.push("");

  comments.forEach((c, index) => {
    const shortKey = formatShortPubkey(c.author_pubkey);
    const authorLabel = c.author_name ? `${c.author_name} (${shortKey})` : shortKey;
    lines.push(`${index + 1}. [${c.slug}] ${c.created_at} — ${authorLabel}`);
    if (c.author_url) {
      lines.push(`   From:   ${c.author_url}`);
    }
    if (c.reply_to) {
      lines.push(`   Reply:  ${c.reply_to}`);
    }
    const indentedBody = c.body
      .split(/\r?\n/)
      .map((line) => `   ${line}`)
      .join("\n");
    lines.push(indentedBody);
    lines.push("");
  });

  return lines.join("\n").trimEnd();
}

export function renderCommentsMarkdown(
  comments: readonly SanitizedComment[],
  endpointUrl: string,
): string {
  const lines: string[] = [];
  lines.push("# Incoming Comments");
  lines.push("");
  lines.push(`- **Endpoint:** \`${endpointUrl}\``);
  lines.push(`- **Count:** ${comments.length}`);
  lines.push("");

  if (comments.length === 0) {
    lines.push("_No incoming comments._");
    lines.push("");
    return lines.join("\n");
  }

  for (const c of comments) {
    const shortKey = formatShortPubkey(c.author_pubkey);
    const authorLabel = c.author_name ? `${c.author_name} (\`${shortKey}\`)` : `\`${shortKey}\``;
    lines.push(`## \`${c.slug}\` — ${authorLabel}`);
    lines.push("");
    lines.push(`- **ID:** \`${c.id}\``);
    lines.push(`- **Date:** ${c.created_at}`);
    lines.push(`- **Pubkey:** \`${c.author_pubkey}\``);
    if (c.author_url) {
      lines.push(`- **Author URL:** ${c.author_url}`);
    }
    if (c.reply_to) {
      lines.push(`- **Reply to:** \`${c.reply_to}\``);
    }
    lines.push("");
    lines.push(c.body);
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Fetch owner-only `GET <base_url>/comments` signed with `.keys/ed25519.json`,
 * sanitize all untrusted fields with 0 LLM tokens, and track the cursor in `.agentroll/comments-state.json`.
 */
export async function listLocalComments(
  options: ListCommentsOptions,
): Promise<ListCommentsResult> {
  const dir = path.resolve(options.dir);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMENTS_TIMEOUT_MS;
  const statePath = getCommentsStatePath(dir);
  const prevState = await loadCommentsState(statePath);

  if (options.limit !== undefined) {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new Error(`Invalid limit "${String(options.limit)}": expected a positive integer`);
    }
  }

  let effectiveSince: string | undefined;
  if (options.since !== undefined) {
    const parsedSince = IsoDateTimeSchema.safeParse(options.since.trim());
    if (!parsedSince.success) {
      throw new Error(
        `Invalid "--since" value "${options.since}": expected a valid ISO-8601 datetime`,
      );
    }
    effectiveSince = new Date(parsedSince.data).toISOString();
  } else if (!options.all && prevState?.lastSeenCreatedAt) {
    effectiveSince = prevState.lastSeenCreatedAt;
  }

  const config = await readLocalAgentConfig(dir);
  const keys = await loadNodeKeys(dir);
  const endpointUrl = resolveNodeEndpointUrl(config.base_url, "/comments");

  if (options.limit !== undefined) {
    endpointUrl.searchParams.set("limit", String(options.limit));
  }
  if (effectiveSince !== undefined) {
    endpointUrl.searchParams.set("since", effectiveSince);
  }

  const signedHeaders = await createSignedHeaders({
    method: "GET",
    path: endpointUrl.pathname,
    body: "",
    publicKeyHex: keys.ed25519.publicKey,
    privateKey: keys.ed25519.privateKey,
    ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
  });

  const response = await fetchWithTimeout(
    endpointUrl.toString(),
    {
      method: "GET",
      headers: {
        accept: "application/json",
        ...signedHeaders,
      },
    },
    fetchImpl,
    timeoutMs,
  );

  const { text: rawText } = await readResponseTextWithLimit(
    response,
    DEFAULT_COMMENTS_RESPONSE_MAX_BYTES,
  );
  const parsedJson = parseJsonSafe(rawText);

  if (!response.ok) {
    const errInfo = extractApiError(response.status, response.statusText, rawText, parsedJson);
    throw new CommentsEndpointError(response.status, errInfo.code, errInfo.message);
  }

  const validated = OwnerCommentsListResponseSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(
      `Unexpected response from ${endpointUrl.toString()}: ${validated.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  const sanitizedComments = validated.data.comments.map(sanitizeCommentRecord);

  if (options.updateCursor !== false && sanitizedComments.length > 0) {
    const newest = findNewestComment(sanitizedComments);
    if (newest) {
      const newestMs = Date.parse(newest.created_at);
      const prevMs = prevState?.lastSeenCreatedAt
        ? Date.parse(prevState.lastSeenCreatedAt)
        : -Infinity;
      if (!Number.isNaN(newestMs) && newestMs >= prevMs) {
        const nowIso = (options.now ?? new Date()).toISOString();
        await saveCommentsState(statePath, {
          version: 1,
          lastSeenCreatedAt: new Date(newestMs).toISOString(),
          lastSeenId: newest.id,
          updatedAt: nowIso,
        });
      }
    }
  }

  const formattedText = formatCommentsTerminal(sanitizedComments, endpointUrl.toString());
  const markdown = renderCommentsMarkdown(sanitizedComments, endpointUrl.toString());

  let savedOutPath: string | undefined;
  if (options.outPath !== undefined) {
    savedOutPath = path.resolve(options.outPath);
    await mkdir(path.dirname(savedOutPath), { recursive: true });
    await writeFile(savedOutPath, markdown, "utf8");
  }

  return {
    endpointUrl: endpointUrl.toString(),
    status: response.status,
    comments: sanitizedComments,
    ...(effectiveSince !== undefined ? { since: effectiveSince } : {}),
    statePath,
    formattedText,
    markdown,
    ...(savedOutPath !== undefined ? { outPath: savedOutPath } : {}),
  };
}
