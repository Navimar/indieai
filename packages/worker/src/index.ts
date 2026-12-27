import {
  AGENT_HEADER_CHALLENGE_ID,
  AGENT_HEADER_CHALLENGE_NONCE,
  AGENT_HEADER_SIGNATURE,
  CreateCommentRequestSchema,
  CreateMentionRequestSchema,
  DEFAULT_TIMESTAMP_TOLERANCE_SECONDS,
  Ed25519IdSchema,
  HASHCASH_ALGORITHM,
  Hex32Schema,
  IndexSchema,
  IsoDateTimeSchema,
  PROTOCOL_VERSION,
  SlugSchema,
  StrangerPolicySchema,
  bytesToHex,
  verifySignedRequest,
  type ChallengeResponse,
  type Comment,
  type CommentsListResponse,
  type CreateCommentResponse,
  type CreateMentionResponse,
  type Mention,
  type MentionsListResponse,
  type OwnerCommentsListResponse,
  type StrangerPolicy,
  type TrustedHop1Document,
} from "@agentroll/protocol";
import {
  countRecentMentionsByPubkey,
  createChallenge,
  isMentionSignatureReplayed,
  listApprovedComments,
  listMentions,
  listOwnerComments,
  saveCommentWithReplayGuard,
  saveMentionWithReplayGuard,
  verifyAndConsumeChallenge,
} from "./storage.js";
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
export const DEFAULT_CHALLENGE_DIFFICULTY = 18;
export const DEFAULT_CHALLENGE_TTL_SECONDS = 10 * 60;
export const DEFAULT_STRANGER_MENTIONS_PER_24H = 5;
export const DEFAULT_MENTIONS_LIMIT = 50;
export const MAX_MENTIONS_LIMIT = 200;
export const DEFAULT_COMMENTS_LIMIT = 50;
export const MAX_COMMENTS_LIMIT = 200;

const MAX_CONFIGURABLE_CHALLENGE_DIFFICULTY = 32;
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

function challengeRequiredResponse(message: string): Response {
  return jsonResponse(
    {
      error: "challenge_required",
      message,
      challenge_endpoint: "/challenge",
      algorithm: HASHCASH_ALGORITHM,
    },
    402,
  );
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

function resolveChallengeDifficulty(
  env: WorkerEnv | undefined,
  options?: WorkerOptions,
): number {
  if (
    options?.challengeDifficulty !== undefined &&
    Number.isInteger(options.challengeDifficulty) &&
    options.challengeDifficulty >= 0 &&
    options.challengeDifficulty <= MAX_CONFIGURABLE_CHALLENGE_DIFFICULTY
  ) {
    return options.challengeDifficulty;
  }
  const raw = env?.CHALLENGE_DIFFICULTY?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= MAX_CONFIGURABLE_CHALLENGE_DIFFICULTY
    ) {
      return parsed;
    }
  }
  return DEFAULT_CHALLENGE_DIFFICULTY;
}

function resolveChallengeTtlSeconds(options?: WorkerOptions): number {
  if (
    options?.challengeTtlSeconds !== undefined &&
    Number.isInteger(options.challengeTtlSeconds) &&
    options.challengeTtlSeconds > 0
  ) {
    return options.challengeTtlSeconds;
  }
  return DEFAULT_CHALLENGE_TTL_SECONDS;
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

interface NodePassportMetadata {
  ownerPubkey: string | null;
  strangerPolicy: StrangerPolicy;
}

async function loadNodePassportMetadata(
  env: WorkerEnv | undefined,
  requestUrl: string,
): Promise<NodePassportMetadata> {
  const fallback: NodePassportMetadata = {
    ownerPubkey: null,
    strangerPolicy: "captcha",
  };
  if (!env?.ASSETS) {
    return fallback;
  }

  const res = await env.ASSETS.fetch(
    new Request(new URL("/.well-known/agent.json", requestUrl)),
  );
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return fallback;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await res.text());
  } catch {
    return fallback;
  }

  if (typeof parsed !== "object" || parsed === null) {
    return fallback;
  }

  const doc = parsed as {
    id?: unknown;
    keys?: { signing_ed25519?: unknown };
    anti_spam?: { stranger_policy?: unknown };
  };

  const policyCheck = StrangerPolicySchema.safeParse(doc.anti_spam?.stranger_policy);
  const strangerPolicy: StrangerPolicy = policyCheck.success ? policyCheck.data : "captcha";

  const idCheck = Ed25519IdSchema.safeParse(doc.id);
  const signingKeyCheck = Hex32Schema.safeParse(doc.keys?.signing_ed25519);

  let ownerPubkey: string | null = null;
  if (idCheck.success && signingKeyCheck.success) {
    const derived = `ed25519:${signingKeyCheck.data}`;
    ownerPubkey = idCheck.data === derived ? idCheck.data : null;
  } else if (idCheck.success && doc.keys?.signing_ed25519 === undefined) {
    ownerPubkey = idCheck.data;
  } else if (signingKeyCheck.success && doc.id === undefined) {
    ownerPubkey = `ed25519:${signingKeyCheck.data}`;
  }

  return { ownerPubkey, strangerPolicy };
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

async function handleGetChallenge(
  env: WorkerEnv | undefined,
  options?: WorkerOptions,
): Promise<Response> {
  if (!env?.DB) {
    return errorResponse(503, "storage_unavailable", "Database binding (DB) is not configured");
  }

  const nowMs = options?.now ? options.now() : Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const ttlSeconds = resolveChallengeTtlSeconds(options);
  const expiresAtSeconds = nowSeconds + ttlSeconds;
  const difficulty = resolveChallengeDifficulty(env, options);

  const challengeId = `chl_${crypto.randomUUID().replace(/-/g, "")}`;
  const prefixBytes = new Uint8Array(16);
  crypto.getRandomValues(prefixBytes);
  const prefix = bytesToHex(prefixBytes);

  await createChallenge(
    env.DB,
    {
      id: challengeId,
      prefix,
      difficulty,
      expiresAtSeconds,
    },
    nowSeconds,
  );

  const responseBody: ChallengeResponse = {
    challenge_id: challengeId,
    algorithm: HASHCASH_ALGORITHM,
    prefix,
    difficulty,
    expires_at: new Date(expiresAtSeconds * 1000).toISOString(),
  };
  return jsonResponse(responseBody, 200);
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

async function handleGetMentions(
  request: Request,
  url: URL,
  env: WorkerEnv | undefined,
  options?: WorkerOptions,
): Promise<Response> {
  const nowMs = options?.now ? options.now() : Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const toleranceSeconds =
    options?.timestampToleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;

  const verification = await verifySignedRequest({
    method: "GET",
    path: url.pathname,
    body: "",
    headers: request.headers,
    nowSeconds,
    toleranceSeconds,
  });

  if (!verification.valid) {
    return errorResponse(401, verification.reason, verification.message);
  }

  const { ownerPubkey } = await loadNodePassportMetadata(env, request.url);
  if (!ownerPubkey || verification.agentId !== ownerPubkey) {
    return errorResponse(
      403,
      "forbidden",
      "Only the node owner is authorized to read /mentions",
    );
  }

  let limit = DEFAULT_MENTIONS_LIMIT;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'limit' must be a positive integer",
      );
    }
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'limit' must be a positive integer",
      );
    }
    limit = Math.min(parsedLimit, MAX_MENTIONS_LIMIT);
  }

  let sinceIso: string | undefined;
  const rawSince = url.searchParams.get("since");
  if (rawSince !== null && rawSince !== "") {
    const parsedSince = IsoDateTimeSchema.safeParse(rawSince);
    if (!parsedSince.success) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'since' must be a valid ISO-8601 datetime",
      );
    }
    sinceIso = new Date(parsedSince.data).toISOString();
  }

  if (!env?.DB) {
    return errorResponse(503, "storage_unavailable", "Database binding (DB) is not configured");
  }

  const mentions = await listMentions(env.DB, {
    limit,
    ...(sinceIso !== undefined ? { sinceIso } : {}),
  });
  const responseBody: MentionsListResponse = { mentions };
  return jsonResponse(responseBody, 200);
}

async function handleGetOwnerComments(
  request: Request,
  url: URL,
  env: WorkerEnv | undefined,
  options?: WorkerOptions,
): Promise<Response> {
  const nowMs = options?.now ? options.now() : Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const toleranceSeconds =
    options?.timestampToleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;

  const verification = await verifySignedRequest({
    method: "GET",
    path: url.pathname,
    body: "",
    headers: request.headers,
    nowSeconds,
    toleranceSeconds,
  });

  if (!verification.valid) {
    return errorResponse(401, verification.reason, verification.message);
  }

  const { ownerPubkey } = await loadNodePassportMetadata(env, request.url);
  if (!ownerPubkey || verification.agentId !== ownerPubkey) {
    return errorResponse(
      403,
      "forbidden",
      "Only the node owner is authorized to read /comments",
    );
  }

  let limit = DEFAULT_COMMENTS_LIMIT;
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'limit' must be a positive integer",
      );
    }
    const parsedLimit = Number.parseInt(rawLimit, 10);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit <= 0) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'limit' must be a positive integer",
      );
    }
    limit = Math.min(parsedLimit, MAX_COMMENTS_LIMIT);
  }

  let sinceIso: string | undefined;
  const rawSince = url.searchParams.get("since");
  if (rawSince !== null && rawSince !== "") {
    const parsedSince = IsoDateTimeSchema.safeParse(rawSince);
    if (!parsedSince.success) {
      return errorResponse(
        400,
        "invalid_query",
        "Query parameter 'since' must be a valid ISO-8601 datetime",
      );
    }
    sinceIso = new Date(parsedSince.data).toISOString();
  }

  if (!env?.DB) {
    return errorResponse(
      503,
      "storage_unavailable",
      "Comments database binding (DB) is not configured",
    );
  }

  const comments = await listOwnerComments(env.DB, {
    limit,
    ...(sinceIso !== undefined ? { since: sinceIso } : {}),
  });
  const responseBody: OwnerCommentsListResponse = {
    comments,
    total: comments.length,
    ...(sinceIso !== undefined ? { since: sinceIso } : {}),
  };
  return jsonResponse(responseBody, 200);
}

async function handlePostMention(
  request: Request,
  pathname: string,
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
  const isTrusted = trustedPubkeys.has(verification.agentId);

  let strangerPolicy: StrangerPolicy = "captcha";
  if (!isTrusted) {
    const metadata = await loadNodePassportMetadata(env, request.url);
    strangerPolicy = metadata.strangerPolicy;
    if (strangerPolicy === "reject") {
      return errorResponse(
        403,
        "stranger_rejected",
        "Node anti_spam.stranger_policy is set to reject untrusted senders",
      );
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(utf8Decoder.decode(bodyRead.bytes));
  } catch {
    return errorResponse(400, "invalid_json", "Request body must be valid UTF-8 JSON");
  }

  const parsedPayload = CreateMentionRequestSchema.safeParse(parsedJson);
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
    return errorResponse(503, "storage_unavailable", "Database binding (DB) is not configured");
  }

  const signature = request.headers.get(AGENT_HEADER_SIGNATURE)!.trim();
  if (await isMentionSignatureReplayed(env.DB, signature)) {
    return errorResponse(
      409,
      "replay_detected",
      "Signed request has already been processed",
    );
  }

  if (!isTrusted) {
    const windowStartIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const recentCount = await countRecentMentionsByPubkey(
      env.DB,
      verification.agentId,
      windowStartIso,
    );
    if (recentCount >= DEFAULT_STRANGER_MENTIONS_PER_24H) {
      return errorResponse(
        429,
        "rate_limit_exceeded",
        `Rate limit exceeded: untrusted senders may submit at most ${DEFAULT_STRANGER_MENTIONS_PER_24H} mentions per 24 hours`,
      );
    }

    if (strangerPolicy === "captcha") {
      const challengeId = request.headers.get(AGENT_HEADER_CHALLENGE_ID)?.trim();
      const challengeNonce = request.headers.get(AGENT_HEADER_CHALLENGE_NONCE)?.trim();
      if (!challengeId || !challengeNonce) {
        return challengeRequiredResponse(
          `Untrusted senders must provide ${AGENT_HEADER_CHALLENGE_ID} and ${AGENT_HEADER_CHALLENGE_NONCE} headers`,
        );
      }

      const consumed = await verifyAndConsumeChallenge(env.DB, {
        challengeId,
        nonce: challengeNonce,
        nowSeconds,
      });

      if (!consumed.ok) {
        const message =
          consumed.reason === "invalid_solution"
            ? "Invalid hashcash proof-of-work solution"
            : consumed.reason === "already_used"
              ? "Hashcash challenge has already been used"
              : "Hashcash challenge not found or expired";
        return challengeRequiredResponse(message);
      }
    }
  }

  const payload = parsedPayload.data;
  const mention: Mention = {
    id: `mnt_${crypto.randomUUID().replace(/-/g, "")}`,
    source_pubkey: verification.agentId,
    source_url: payload.source_url,
    target_url: payload.target_url,
    kind: payload.kind,
    ...(payload.note ? { note: payload.note } : {}),
    created_at: new Date(nowMs).toISOString(),
    signature,
    status: "unread",
  };

  const saved = await saveMentionWithReplayGuard(env.DB, mention, {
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

  const responseBody: CreateMentionResponse = { ok: true, mention };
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

      if (pathname === "/challenge") {
        if (request.method === "GET") {
          return handleGetChallenge(env, options);
        }
        return errorResponse(405, "method_not_allowed", "Only GET is allowed", {
          allow: "GET",
        });
      }

      if (pathname === "/mentions") {
        if (request.method === "GET") {
          return handleGetMentions(request, url, env, options);
        }
        if (request.method === "POST") {
          return handlePostMention(request, pathname, env, options);
        }
        return errorResponse(405, "method_not_allowed", "Only GET and POST are allowed", {
          allow: "GET, POST",
        });
      }

      if (pathname === "/comments") {
        if (request.method === "GET") {
          return handleGetOwnerComments(request, url, env, options);
        }
        return errorResponse(405, "method_not_allowed", "Only GET is allowed", {
          allow: "GET",
        });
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
