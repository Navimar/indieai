import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentConfigSchema,
  CreateCommentRequestSchema,
  CreateCommentResponseSchema,
  SlugSchema,
  createSignedHeaders,
  type Comment,
} from "@agentroll/protocol";
import { fetchWithTimeout, normalizeUrl } from "./follow.js";
import { loadNodeKeys } from "./keys.js";

export const DEFAULT_COMMENT_TIMEOUT_MS = 10_000;
export const MAX_COMMENT_PAYLOAD_BYTES = 8 * 1024;

export interface PostCommentOptions {
  dir: string;
  nodeUrl: string;
  slug: string;
  text: string;
  replyTo?: string;
  authorName?: string;
  authorUrl?: string;
  timestamp?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PostCommentResult {
  endpointUrl: string;
  status: number;
  comment: Comment;
}

async function readOptionalAuthorMetadata(
  dir: string,
): Promise<{ name?: string; baseUrl?: string }> {
  try {
    const raw = await readFile(path.join(dir, "agent.config.json"), "utf8");
    const parsed = AgentConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    return {
      name: parsed.data.name,
      baseUrl: parsed.data.base_url,
    };
  } catch {
    return {};
  }
}

export function buildCommentsEndpointUrl(nodeUrl: string, slug: string): URL {
  const normalized = normalizeUrl(nodeUrl);
  const parsed = new URL(normalized);
  parsed.search = "";
  parsed.hash = "";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = `${basePath}/kb/${slug}/comments`;
  return parsed;
}

export async function postComment(options: PostCommentOptions): Promise<PostCommentResult> {
  const dir = path.resolve(options.dir);

  const slugCheck = SlugSchema.safeParse(options.slug.trim());
  if (!slugCheck.success) {
    throw new Error(
      `Invalid slug "${options.slug}": ${slugCheck.error.issues[0]?.message ?? "invalid"}`,
    );
  }
  const slug = slugCheck.data;

  const trimmedText = options.text.trim();
  if (trimmedText.length === 0) {
    throw new Error("Comment text must not be empty");
  }

  const endpointUrl = buildCommentsEndpointUrl(options.nodeUrl, slug);
  const keys = await loadNodeKeys(dir);
  const configMeta = await readOptionalAuthorMetadata(dir);

  const authorName = options.authorName ?? configMeta.name;
  const authorUrl = options.authorUrl ?? configMeta.baseUrl;

  const payloadCheck = CreateCommentRequestSchema.safeParse({
    body: trimmedText,
    ...(authorUrl !== undefined ? { author_url: authorUrl } : {}),
    ...(authorName !== undefined ? { author_name: authorName } : {}),
    ...(options.replyTo !== undefined ? { reply_to: options.replyTo } : {}),
  });

  if (!payloadCheck.success) {
    throw new Error(
      `Invalid comment payload: ${payloadCheck.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  const bodyJson = JSON.stringify(payloadCheck.data);
  const bodyBytes = Buffer.byteLength(bodyJson, "utf8");
  if (bodyBytes > MAX_COMMENT_PAYLOAD_BYTES) {
    throw new Error(
      `Comment payload (${bodyBytes} bytes) exceeds the ${MAX_COMMENT_PAYLOAD_BYTES}-byte limit`,
    );
  }

  const signedHeaders = await createSignedHeaders({
    method: "POST",
    path: endpointUrl.pathname,
    body: bodyJson,
    publicKeyHex: keys.ed25519.publicKey,
    privateKey: keys.ed25519.privateKey,
    ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
  });

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMENT_TIMEOUT_MS;

  const response = await fetchWithTimeout(
    endpointUrl.toString(),
    {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        accept: "application/json",
        ...signedHeaders,
      },
      body: bodyJson,
    },
    fetchImpl,
    timeoutMs,
  );

  const rawText = await response.text();
  let parsedJson: unknown;
  try {
    parsedJson = rawText.length > 0 ? JSON.parse(rawText) : undefined;
  } catch {
    parsedJson = undefined;
  }

  if (!response.ok) {
    const errRecord =
      typeof parsedJson === "object" && parsedJson !== null
        ? (parsedJson as { error?: unknown; message?: unknown })
        : undefined;
    const code = typeof errRecord?.error === "string" ? errRecord.error : `http_${response.status}`;
    const msg =
      typeof errRecord?.message === "string"
        ? errRecord.message
        : rawText.trim() || response.statusText || "Request failed";
    throw new Error(`Comment request failed (${response.status} ${code}): ${msg}`);
  }

  const validated = CreateCommentResponseSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(
      `Unexpected response from ${endpointUrl.toString()}: ${validated.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  return {
    endpointUrl: endpointUrl.toString(),
    status: response.status,
    comment: validated.data.comment,
  };
}
