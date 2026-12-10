import {
  AGENT_HEADER_SIGNATURE,
  CreateCommentRequestSchema,
  DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
  Ed25519IdSchema,
  IndexSchema,
  PROTOCOL_VERSION,
  SlugSchema,
  verifySignedRequest,
  type Comment,
  type CommentsListResponse,
  type CreateCommentResponse,
  type TrustedHop1Document,
} from "@agentroll/protocol";
import { listApprovedComments, saveCommentWithReplayGuard } from "./storage.js";
import type {
  ExecutionContextLike,
  WorkerEnv,
  WorkerOptions,
} from "./types.js";

export type { TrustedHop1Document };
export type {
  AssetsFetcher,
  D1Database,
  D1Meta,
  D1PreparedStatement,
  D1Result,
  ExecutionContextLike,
  WorkerEnv,
  WorkerOptions,
} from "./types.js";

export const DEFAULT_MAX_COMMENT_BODY_BYTES = 8 * 1024;
const COMMENTS_ROUTE_REGEX = /^\/kb\/(.+)\/comments$/;
const INTERNAL_ASSET_PATHS = new Set([
  "/trusted-hop1.json",
  "/wot-hop2.json",
  "/taste.md",
]);
const SHORT_CACHE_PATHS = new Set([
  "/",
  "/index.html",
  "/.well-known/agent.json",
  "/llms.txt",
  "/index.json",
  "/changes.json",
  "/links.json",
]);

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function errorResponse(
  status: number,
  error: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error, message }, status, extraHeaders);
}

function resolveContentType(pathname: string): string | null {
  const lower = pathname.toLowerCase();
  if (lower === "/" || lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".md") || lower === "/llms.txt" || lower === "/llms-full.txt") {
    return "text/markdown; charset=utf-8";
  }
  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  if (lower.endsWith(".txt")) {
    return "text/plain; charset=utf-8";
  }
  return null;
}

function resolveCacheControl(pathname: string): string {
  return SHORT_CACHE_PATHS.has(pathname)
    ? "public, max-age=60, s-maxage=300"
    : "public, max-age=300, s-maxage=3600";
}

function resolveMaxBodyBytes(env: WorkerEnv | undefined, options?: WorkerOptions): number {
  if (options?.maxBodyBytes !== undefined) {
    return options.maxBodyBytes;
  }
  const raw = env?.MAX_COMMENT_BODY_BYTES;
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_MAX_COMMENT_BODY_BYTES;
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false }> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false };
    }
  }

  if (!request.body) {
    return { ok: true, bytes: new Uint8Array(0) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
    chunks.push(value);
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

function isInternalAssetPath(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }
  const normalized = decoded.replace(/\/+/g, "/").replace(/\/$/, "").toLowerCase();
  if (INTERNAL_ASSET_PATHS.has(normalized)) {
    return true;
  }
  return normalized === "/.keys" || normalized.startsWith("/.keys/");
}

function parseTrustedPubkeys(rawJson: string): Set<string> {
  const trusted = new Set<string>();
  const addCandidate = (value: unknown) => {
    const checked = Ed25519IdSchema.safeParse(value);
    if (checked.success) {
      trusted.add(checked.data);
    }
  };

  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        addCandidate(item);
      }
    } else if (typeof parsed === "object" && parsed !== null) {
      const doc = parsed as { pubkeys?: unknown; entries?: unknown };
      if (Array.isArray(doc.pubkeys)) {
        for (const item of doc.pubkeys) {
          addCandidate(item);
        }
      }
      if (Array.isArray(doc.entries)) {
        for (const entry of doc.entries) {
          if (typeof entry === "object" && entry !== null) {
            addCandidate((entry as { pubkey?: unknown }).pubkey);
          }
        }
      }
    }
  } catch {
    // Fail closed on malformed trust configuration.
  }
  return trusted;
}

async function loadTrustedHop1Pubkeys(
  env: WorkerEnv | undefined,
  requestUrl: string,
): Promise<Set<string>> {
  if (env?.TRUSTED_HOP1_JSON) {
    return parseTrustedPubkeys(env.TRUSTED_HOP1_JSON);
  }
  if (!env?.ASSETS) {
    return new Set();
  }
  const res = await env.ASSETS.fetch(new Request(new URL("/trusted-hop1.json", requestUrl)));
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return new Set();
  }
  return parseTrustedPubkeys(await res.text());
}

async function slugExists(
  env: WorkerEnv | undefined,
  slug: string,
  requestUrl: string,
): Promise<boolean> {
  if (!env?.ASSETS) {
    return false;
  }
  const indexRes = await env.ASSETS.fetch(new Request(new URL("/index.json", requestUrl)));
  if (indexRes.ok) {
    try {
      const parsed = IndexSchema.safeParse(await indexRes.json());
      if (parsed.success) {
        return parsed.data.entries.some((entry) => entry.slug === slug);
      }
    } catch {
      return false;
    }
  } else {
    await indexRes.body?.cancel().catch(() => {});
  }

  const articleRes = await env.ASSETS.fetch(
    new Request(new URL(`/kb/${slug}/article.md`, requestUrl)),
  );
  await articleRes.body?.cancel().catch(() => {});
  return articleRes.ok;
}

async function handleStaticAsset(
  request: Request,
  pathname: string,
  env: WorkerEnv | undefined,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Only GET and HEAD are allowed", {
      allow: "GET, HEAD",
    });
  }
  if (isInternalAssetPath(pathname) || !env?.ASSETS) {
    return errorResponse(404, "not_found", "Resource not found");
  }

  let assetRes = await env.ASSETS.fetch(request);
  if (pathname === "/" && assetRes.status === 404) {
    await assetRes.body?.cancel().catch(() => {});
    const indexRequest = new Request(new URL("/index.html", request.url), {
      method: request.method,
      headers: request.headers,
    });
    assetRes = await env.ASSETS.fetch(indexRequest);
  }
  const headers = new Headers(assetRes.headers);
  headers.set("x-content-type-options", "nosniff");

  if (assetRes.status >= 200 && assetRes.status < 400) {
    const contentType = resolveContentType(pathname);
    if (contentType) {
      headers.set("content-type", contentType);
    }
    headers.set("cache-control", resolveCacheControl(pathname));
  } else {
    headers.set("cache-control", "no-store");
  }

  if (request.method === "HEAD") {
    await assetRes.body?.cancel().catch(() => {});
    return new Response(null, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  }

  return new Response(assetRes.body, {
    status: assetRes.status,
    statusText: assetRes.statusText,
    headers,
  });
}

async function handleGetComments(
  slug: string,
  requestUrl: string,
  env: WorkerEnv | undefined,
): Promise<Response> {
  if (!(await slugExists(env, slug, requestUrl))) {
    return errorResponse(404, "slug_not_found", `Knowledge base entry "${slug}" does not exist`);
  }
  if (!env?.DB) {
    return errorResponse(503, "storage_unavailable", "Comments database binding (DB) is not configured");
  }

  const comments = await listApprovedComments(env.DB, slug);
  const body: CommentsListResponse = { slug, comments };
  return jsonResponse(body, 200);
}

async function handlePostComment(
  request: Request,
  pathname: string,
  slug: string,
  env: WorkerEnv | undefined,
  options?: WorkerOptions,
): Promise<Response> {
  const rawContentType = request.headers.get("content-type");
  if (rawContentType) {
    const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (mediaType && mediaType !== "application/json") {
      return errorResponse(415, "unsupported_media_type", "Expected Content-Type: application/json");
    }
  }

  const maxBodyBytes = resolveMaxBodyBytes(env, options);
  const bodyRead = await readBodyWithLimit(request, maxBodyBytes);
  if (!bodyRead.ok) {
    return errorResponse(
      413,
      "payload_too_large",
      `Request body exceeds the ${maxBodyBytes}-byte limit`,
    );
  }

  const nowMs = options?.now ? options.now() : Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const toleranceSeconds =
    options?.timestampToleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;

  const verification = await verifySignedRequest({
    method: "POST",
    path: pathname,
    body: bodyRead.bytes,
    headers: request.headers,
    nowSeconds,
    toleranceSeconds,
  });

  if (!verification.valid) {
    return errorResponse(401, verification.reason, verification.message);
  }

  const trustedPubkeys = await loadTrustedHop1Pubkeys(env, request.url);
  if (!trustedPubkeys.has(verification.agentId)) {
    return errorResponse(
      403,
      "untrusted_pubkey",
      "Sender pubkey is not authorized in the 1st-circle trust list",
    );
  }

  if (!(await slugExists(env, slug, request.url))) {
    return errorResponse(404, "slug_not_found", `Knowledge base entry "${slug}" does not exist`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(utf8Decoder.decode(bodyRead.bytes));
  } catch {
    return errorResponse(400, "invalid_json", "Request body must be valid UTF-8 JSON");
  }

  const parsedPayload = CreateCommentRequestSchema.safeParse(parsedJson);
  if (!parsedPayload.success) {
    return errorResponse(
      400,
      "invalid_payload",
      parsedPayload.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; "),
    );
  }

  if (!env?.DB) {
    return errorResponse(503, "storage_unavailable", "Comments database binding (DB) is not configured");
  }

  const signature = request.headers.get(AGENT_HEADER_SIGNATURE)!.trim();
  const payload = parsedPayload.data;
  const comment: Comment = {
    id: `cmt_${crypto.randomUUID().replace(/-/g, "")}`,
    slug,
    author_pubkey: verification.agentId,
    ...(payload.author_url ? { author_url: payload.author_url } : {}),
    ...(payload.author_name ? { author_name: payload.author_name } : {}),
    body: payload.body,
    ...(payload.reply_to !== undefined && payload.reply_to !== null
      ? { reply_to: payload.reply_to }
      : {}),
    created_at: new Date(nowMs).toISOString(),
    signature,
    status: "approved",
  };

  const saved = await saveCommentWithReplayGuard(env.DB, comment, {
    nowSeconds,
    expiresAtSeconds: verification.timestamp + toleranceSeconds,
  });

  if (!saved.ok) {
    return errorResponse(
      409,
      "replay_detected",
      "Signed request has already been processed",
    );
  }

  const responseBody: CreateCommentResponse = { ok: true, comment };
  return jsonResponse(responseBody, 201);
}

export function createWorker(options?: WorkerOptions) {
  return {
    async fetch(
      request: Request,
      env?: WorkerEnv,
      _ctx?: ExecutionContextLike,
    ): Promise<Response> {
      const url = new URL(request.url);
      const pathname = url.pathname;

      if (pathname === "/health") {
        if (request.method !== "GET" && request.method !== "HEAD") {
          return errorResponse(405, "method_not_allowed", "Only GET and HEAD are allowed", {
            allow: "GET, HEAD",
          });
        }
        const res = jsonResponse({ ok: true, protocol_version: PROTOCOL_VERSION }, 200);
        return request.method === "HEAD"
          ? new Response(null, { status: res.status, headers: res.headers })
          : res;
      }

      const commentsMatch = COMMENTS_ROUTE_REGEX.exec(pathname);
      if (commentsMatch) {
        const rawSlug = commentsMatch[1] ?? "";
        const slugResult = SlugSchema.safeParse(rawSlug);
        if (!slugResult.success) {
          return errorResponse(400, "invalid_slug", "Invalid knowledge base slug");
        }
        const slug = slugResult.data;

        if (request.method === "GET") {
          return handleGetComments(slug, request.url, env);
        }
        if (request.method === "POST") {
          return handlePostComment(request, pathname, slug, env, options);
        }
        return errorResponse(405, "method_not_allowed", "Only GET and POST are allowed", {
          allow: "GET, POST",
        });
      }

      return handleStaticAsset(request, pathname, env);
    },
  };
}

export default createWorker();
