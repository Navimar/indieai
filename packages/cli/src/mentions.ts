import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AGENT_HEADER_CHALLENGE_ID,
  AGENT_HEADER_CHALLENGE_NONCE,
  AgentConfigSchema,
  ChallengeResponseSchema,
  CreateMentionRequestSchema,
  CreateMentionResponseSchema,
  IsoDateTimeSchema,
  LinksSchema,
  MentionKindSchema,
  MentionsListResponseSchema,
  createSignedHeaders,
  solveHashcash,
  type AgentConfig,
  type LinkRelation,
  type Mention,
  type MentionKind,
  type MentionStatus,
} from "@agentroll/protocol";
import { z } from "zod";
import { LOCAL_STATE_DIR_NAME, formatShortPubkey } from "./digest.js";
import {
  fetchAgentPassport,
  fetchWithTimeout,
  normalizeUrl,
  readResponseTextWithLimit,
} from "./follow.js";
import { loadNodeKeys } from "./keys.js";
import { sanitizeText } from "./sanitizer.js";

export const DEFAULT_MENTION_TIMEOUT_MS = 10_000;
export const DEFAULT_MENTION_RESPONSE_MAX_BYTES = 512 * 1024;
export const MAX_CLIENT_HASHCASH_DIFFICULTY = 24;
export const DEFAULT_CLIENT_HASHCASH_MAX_ITERATIONS = 10_000_000;
export const SENT_MENTIONS_FILE_NAME = "sent-mentions.json";
export const MENTIONS_STATE_FILE_NAME = "mentions-state.json";

const MentionsStateSchema = z
  .object({
    version: z.literal(1),
    lastSeenCreatedAt: IsoDateTimeSchema.optional(),
    lastSeenId: z.string().trim().min(1).max(128).optional(),
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

export type MentionsState = z.infer<typeof MentionsStateSchema>;

const SentMentionRecordSchema = z
  .object({
    sentAt: z.string(),
    kind: MentionKindSchema.default("follow"),
    mentionId: z.string().optional(),
  })
  .strict();

const SentMentionsStateSchema = z
  .object({
    version: z.literal(1),
    sent: z.record(z.string(), SentMentionRecordSchema),
  })
  .strict();

export type SentMentionRecord = z.infer<typeof SentMentionRecordSchema>;
export type SentMentionsState = z.infer<typeof SentMentionsStateSchema>;

export interface SendMentionOptions {
  dir: string;
  targetNodeUrl: string;
  kind?: MentionKind;
  targetUrl?: string;
  note?: string;
  timestamp?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Maximum hashcash difficulty the client is willing to solve (hard-capped at 24). */
  maxChallengeDifficulty?: number;
  /** Maximum hashcash iterations before aborting locally (default: 10_000_000). */
  maxHashcashIterations?: number;
}

export interface SendMentionResult {
  endpointUrl: string;
  status: number;
  mention: Mention;
  challengeSolved: boolean;
  challengeDifficulty?: number;
}

export interface SanitizedMention {
  id: string;
  source_pubkey: string;
  source_url: string;
  target_url: string;
  kind: MentionKind;
  note?: string;
  created_at: string;
  status: MentionStatus;
}

export interface ListMentionsOptions {
  dir: string;
  limit?: number;
  since?: string;
  outPath?: string;
  timestamp?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface ListMentionsResult {
  endpointUrl: string;
  status: number;
  mentions: SanitizedMention[];
  formattedText: string;
  markdown: string;
  outPath?: string;
}

export interface PendingMentionTarget {
  url: string;
  normalizedUrl: string;
  relation: LinkRelation;
  note?: string;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function getSentMentionsPath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, SENT_MENTIONS_FILE_NAME);
}

export function getMentionsStatePath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, MENTIONS_STATE_FILE_NAME);
}

export async function loadMentionsState(statePath: string): Promise<MentionsState | null> {
  if (!(await pathExists(statePath))) {
    return null;
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = MentionsStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function saveMentionsState(
  statePath: string,
  state: MentionsState,
): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

export async function loadSentMentionsState(statePath: string): Promise<SentMentionsState> {
  if (!(await pathExists(statePath))) {
    return { version: 1, sent: {} };
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = SentMentionsStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { version: 1, sent: {} };
  } catch {
    return { version: 1, sent: {} };
  }
}

export async function saveSentMentionsState(
  statePath: string,
  state: SentMentionsState,
): Promise<void> {
  const sortedSent: Record<string, SentMentionRecord> = {};
  for (const key of Object.keys(state.sent).sort()) {
    sortedSent[key] = state.sent[key]!;
  }
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(
    statePath,
    `${JSON.stringify({ version: 1, sent: sortedSent }, null, 2)}\n`,
    "utf8",
  );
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

export function resolveNodeEndpointUrl(nodeUrl: string, endpointPath: string): URL {
  const normalized = normalizeUrl(nodeUrl);
  const parsed = new URL(normalized);
  parsed.search = "";
  parsed.hash = "";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const cleanEndpoint = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  parsed.pathname = `${basePath}${cleanEndpoint}`;
  return parsed;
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
): { code: string; message: string; challengeEndpoint?: string } {
  const record =
    typeof parsedJson === "object" && parsedJson !== null
      ? (parsedJson as {
          error?: unknown;
          message?: unknown;
          challenge_endpoint?: unknown;
        })
      : undefined;
  const code = typeof record?.error === "string" ? record.error : `http_${status}`;
  const message =
    typeof record?.message === "string"
      ? record.message
      : rawText.trim() || statusText || "Request failed";
  const challengeEndpoint =
    typeof record?.challenge_endpoint === "string" && record.challenge_endpoint.startsWith("/")
      ? record.challenge_endpoint
      : undefined;
  return {
    code,
    message,
    ...(challengeEndpoint !== undefined ? { challengeEndpoint } : {}),
  };
}

/**
 * Send a cryptographically signed `POST /mentions` ping to a target agentroll node.
 * Automatically discovers `endpoints.mentions` / `endpoints.challenge` from `/.well-known/agent.json`
 * and solves `hashcash-sha256-v1` challenges locally (with DoS protection: difficulty <= 24).
 */
export async function sendMention(options: SendMentionOptions): Promise<SendMentionResult> {
  const dir = path.resolve(options.dir);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MENTION_TIMEOUT_MS;

  const kindCheck = MentionKindSchema.safeParse(options.kind ?? "mention");
  if (!kindCheck.success) {
    throw new Error(
      `Invalid mention kind "${String(options.kind)}": expected follow, mention, reply, or hello`,
    );
  }
  const kind = kindCheck.data;

  const normalizedTargetNodeUrl = normalizeUrl(options.targetNodeUrl);
  const targetUrl =
    options.targetUrl !== undefined ? normalizeUrl(options.targetUrl) : normalizedTargetNodeUrl;

  const config = await readLocalAgentConfig(dir);
  const sourceUrl = normalizeUrl(config.base_url);
  const keys = await loadNodeKeys(dir);

  const trimmedNote = options.note !== undefined ? options.note.trim() : undefined;
  const payloadCheck = CreateMentionRequestSchema.safeParse({
    source_url: sourceUrl,
    target_url: targetUrl,
    kind,
    ...(trimmedNote !== undefined && trimmedNote.length > 0 ? { note: trimmedNote } : {}),
  });

  if (!payloadCheck.success) {
    throw new Error(
      `Invalid mention payload: ${payloadCheck.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  const bodyJson = JSON.stringify(payloadCheck.data);

  const passport = await fetchAgentPassport(normalizedTargetNodeUrl, {
    fetchImpl,
    timeoutMs,
  });
  const mentionsPath = passport?.endpoints.mentions ?? "/mentions";
  const defaultChallengePath = passport?.endpoints.challenge ?? "/challenge";
  const mentionsUrl = resolveNodeEndpointUrl(normalizedTargetNodeUrl, mentionsPath);

  const postOnce = async (
    extraHeaders?: Record<string, string>,
  ): Promise<{ response: Response; rawText: string; parsedJson: unknown }> => {
    const signedHeaders = await createSignedHeaders({
      method: "POST",
      path: mentionsUrl.pathname,
      body: bodyJson,
      publicKeyHex: keys.ed25519.publicKey,
      privateKey: keys.ed25519.privateKey,
      ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
    });

    const response = await fetchWithTimeout(
      mentionsUrl.toString(),
      {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          accept: "application/json",
          ...signedHeaders,
          ...extraHeaders,
        },
        body: bodyJson,
      },
      fetchImpl,
      timeoutMs,
    );

    const { text: rawText } = await readResponseTextWithLimit(
      response,
      DEFAULT_MENTION_RESPONSE_MAX_BYTES,
    );
    return {
      response,
      rawText,
      parsedJson: parseJsonSafe(rawText),
    };
  };

  let attempt = await postOnce();
  let challengeSolved = false;
  let challengeDifficulty: number | undefined;

  if (!attempt.response.ok) {
    const errInfo = extractApiError(
      attempt.response.status,
      attempt.response.statusText,
      attempt.rawText,
      attempt.parsedJson,
    );

    if (attempt.response.status === 402 || errInfo.code === "challenge_required") {
      const challengePath = errInfo.challengeEndpoint ?? defaultChallengePath;
      const challengeUrl = resolveNodeEndpointUrl(normalizedTargetNodeUrl, challengePath);

      const challengeRes = await fetchWithTimeout(
        challengeUrl.toString(),
        {
          method: "GET",
          headers: { accept: "application/json" },
        },
        fetchImpl,
        timeoutMs,
      );
      const { text: challengeRawText } = await readResponseTextWithLimit(
        challengeRes,
        DEFAULT_MENTION_RESPONSE_MAX_BYTES,
      );
      const challengeJson = parseJsonSafe(challengeRawText);

      if (!challengeRes.ok) {
        const chErr = extractApiError(
          challengeRes.status,
          challengeRes.statusText,
          challengeRawText,
          challengeJson,
        );
        throw new Error(
          `Challenge request failed (${challengeRes.status} ${chErr.code}): ${chErr.message}`,
        );
      }

      const parsedChallenge = ChallengeResponseSchema.safeParse(challengeJson);
      if (!parsedChallenge.success) {
        throw new Error(
          `Invalid challenge response from ${challengeUrl.toString()}: ${parsedChallenge.error.issues
            .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
            .join("; ")}`,
        );
      }

      const challenge = parsedChallenge.data;
      const maxDifficulty = Math.min(
        options.maxChallengeDifficulty ?? MAX_CLIENT_HASHCASH_DIFFICULTY,
        MAX_CLIENT_HASHCASH_DIFFICULTY,
      );
      if (challenge.difficulty > maxDifficulty) {
        throw new Error(
          `Refusing to solve hashcash challenge with difficulty ${challenge.difficulty} (maximum allowed: ${maxDifficulty})`,
        );
      }

      const maxIterations =
        options.maxHashcashIterations ?? DEFAULT_CLIENT_HASHCASH_MAX_ITERATIONS;
      const nonce = await solveHashcash(challenge.prefix, challenge.difficulty, maxIterations);
      challengeSolved = true;
      challengeDifficulty = challenge.difficulty;

      attempt = await postOnce({
        [AGENT_HEADER_CHALLENGE_ID]: challenge.challenge_id,
        [AGENT_HEADER_CHALLENGE_NONCE]: nonce,
      });
    }
  }

  if (!attempt.response.ok) {
    const errInfo = extractApiError(
      attempt.response.status,
      attempt.response.statusText,
      attempt.rawText,
      attempt.parsedJson,
    );
    throw new Error(
      `Mention request failed (${attempt.response.status} ${errInfo.code}): ${errInfo.message}`,
    );
  }

  const validated = CreateMentionResponseSchema.safeParse(attempt.parsedJson);
  if (!validated.success) {
    throw new Error(
      `Unexpected response from ${mentionsUrl.toString()}: ${validated.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  return {
    endpointUrl: mentionsUrl.toString(),
    status: attempt.response.status,
    mention: validated.data.mention,
    challengeSolved,
    ...(challengeDifficulty !== undefined ? { challengeDifficulty } : {}),
  };
}

/**
 * Deterministically sanitize an untrusted single-line field (0 tokens LLM).
 * Strips invisible Unicode, BiDi overrides, control chars, raw HTML, and external Markdown images,
 * then collapses whitespace/newlines into single spaces so output cannot break formatting.
 */
export function sanitizeMentionField(raw: string, maxChars: number): string {
  const sanitized = sanitizeText(raw, { maxChars }).content;
  return sanitized.replace(/\s+/g, " ").trim();
}

export function sanitizeMentionRecord(mention: Mention): SanitizedMention {
  const cleanSourceUrl = sanitizeMentionField(mention.source_url, 2048);
  const cleanTargetUrl = sanitizeMentionField(mention.target_url, 2048);
  const cleanNote =
    mention.note !== undefined ? sanitizeMentionField(mention.note, 280) : undefined;

  return {
    id: mention.id,
    source_pubkey: mention.source_pubkey,
    source_url: cleanSourceUrl,
    target_url: cleanTargetUrl,
    kind: mention.kind,
    ...(cleanNote !== undefined && cleanNote.length > 0 ? { note: cleanNote } : {}),
    created_at: mention.created_at,
    status: mention.status,
  };
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function formatMentionsTerminal(
  mentions: readonly SanitizedMention[],
  endpointUrl: string,
): string {
  if (mentions.length === 0) {
    return `No incoming mentions found at ${endpointUrl}.`;
  }

  const lines: string[] = [];
  lines.push(`Incoming mentions (${mentions.length}) from ${endpointUrl}`);
  lines.push("");

  mentions.forEach((m, index) => {
    const shortKey = formatShortPubkey(m.source_pubkey);
    lines.push(`${index + 1}. [${m.kind}] ${m.created_at} — ${m.source_url}`);
    lines.push(`   Pubkey: ${m.source_pubkey} (${shortKey})`);
    if (m.target_url) {
      lines.push(`   Target: ${m.target_url}`);
    }
    if (m.note) {
      lines.push(`   Note:   ${m.note}`);
    }
    lines.push(`   Follow: agentroll follow ${m.source_url}`);
  });

  return lines.join("\n");
}

export function renderMentionsMarkdown(
  mentions: readonly SanitizedMention[],
  endpointUrl: string,
): string {
  const lines: string[] = [];
  lines.push("# Incoming Mentions");
  lines.push("");
  lines.push(`- **Endpoint:** \`${endpointUrl}\``);
  lines.push(`- **Count:** ${mentions.length}`);
  lines.push("");

  if (mentions.length === 0) {
    lines.push("_No incoming mentions._");
    lines.push("");
    return lines.join("\n");
  }

  lines.push("| Date | Kind | Source | Pubkey | Note | Follow |");
  lines.push("| --- | --- | --- | --- | --- | --- |");

  for (const m of mentions) {
    const dateCell = escapeMarkdownTableCell(m.created_at);
    const kindCell = escapeMarkdownTableCell(m.kind);
    const sourceCell = escapeMarkdownTableCell(m.source_url);
    const pubkeyCell = `\`${escapeMarkdownTableCell(formatShortPubkey(m.source_pubkey))}\``;
    const noteCell = m.note ? escapeMarkdownTableCell(m.note) : "—";
    const followCell = `\`agentroll follow ${escapeMarkdownTableCell(m.source_url)}\``;
    lines.push(
      `| ${dateCell} | ${kindCell} | ${sourceCell} | ${pubkeyCell} | ${noteCell} | ${followCell} |`,
    );
  }

  lines.push("");
  lines.push("## Details");
  lines.push("");
  for (const m of mentions) {
    lines.push(`- **${m.source_url}** (\`${m.kind}\`, ${m.created_at})`);
    lines.push(`  - Pubkey: \`${m.source_pubkey}\``);
    lines.push(`  - Target: ${m.target_url}`);
    if (m.note) {
      lines.push(`  - Note: ${m.note}`);
    }
    lines.push(`  - Hint: \`agentroll follow ${m.source_url}\``);
  }
  lines.push("");

  return lines.join("\n");
}

/**
 * Fetch owner-only `GET <base_url>/mentions` signed with `.keys/ed25519.json`,
 * run every untrusted text field through the 0-token sanitizer, and format directly for the human.
 */
export async function listLocalMentions(
  options: ListMentionsOptions,
): Promise<ListMentionsResult> {
  const dir = path.resolve(options.dir);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_MENTION_TIMEOUT_MS;

  if (options.limit !== undefined) {
    if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
      throw new Error(`Invalid limit "${String(options.limit)}": expected a positive integer`);
    }
  }

  let normalizedSince: string | undefined;
  if (options.since !== undefined) {
    const parsedSince = IsoDateTimeSchema.safeParse(options.since.trim());
    if (!parsedSince.success) {
      throw new Error(
        `Invalid "--since" value "${options.since}": expected a valid ISO-8601 datetime`,
      );
    }
    normalizedSince = new Date(parsedSince.data).toISOString();
  }

  const config = await readLocalAgentConfig(dir);
  const keys = await loadNodeKeys(dir);
  const mentionsPath = config.endpoints?.mentions ?? "/mentions";
  const endpointUrl = resolveNodeEndpointUrl(config.base_url, mentionsPath);

  if (options.limit !== undefined) {
    endpointUrl.searchParams.set("limit", String(options.limit));
  }
  if (normalizedSince !== undefined) {
    endpointUrl.searchParams.set("since", normalizedSince);
  }

  // Worker verifies signature against url.pathname with empty body for GET /mentions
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
    DEFAULT_MENTION_RESPONSE_MAX_BYTES,
  );
  const parsedJson = parseJsonSafe(rawText);

  if (!response.ok) {
    const errInfo = extractApiError(response.status, response.statusText, rawText, parsedJson);
    throw new Error(
      `Failed to fetch mentions (${response.status} ${errInfo.code}): ${errInfo.message}`,
    );
  }

  const validated = MentionsListResponseSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new Error(
      `Unexpected response from ${endpointUrl.toString()}: ${validated.error.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ")}`,
    );
  }

  const sanitizedMentions = validated.data.mentions.map(sanitizeMentionRecord);
  const formattedText = formatMentionsTerminal(sanitizedMentions, endpointUrl.toString());
  const markdown = renderMentionsMarkdown(sanitizedMentions, endpointUrl.toString());

  let savedOutPath: string | undefined;
  if (options.outPath !== undefined) {
    savedOutPath = path.resolve(options.outPath);
    await mkdir(path.dirname(savedOutPath), { recursive: true });
    await writeFile(savedOutPath, markdown, "utf8");
  }

  return {
    endpointUrl: endpointUrl.toString(),
    status: response.status,
    mentions: sanitizedMentions,
    formattedText,
    markdown,
    ...(savedOutPath !== undefined ? { outPath: savedOutPath } : {}),
  };
}

/**
 * Find `agent-node` entries in `links.json` that have not yet been sent a `follow` mention
 * according to `.agentroll/sent-mentions.json` (excluding the node's own `base_url`).
 */
export async function getPendingDeployMentionTargets(
  nodeDir: string,
): Promise<PendingMentionTarget[]> {
  const dir = path.resolve(nodeDir);
  const linksPath = path.join(dir, "links.json");
  if (!(await pathExists(linksPath))) {
    return [];
  }

  let linksDoc;
  try {
    const raw = await readFile(linksPath, "utf8");
    const parsed = LinksSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return [];
    }
    linksDoc = parsed.data;
  } catch {
    return [];
  }

  let selfUrl: string | undefined;
  try {
    const config = await readLocalAgentConfig(dir);
    selfUrl = normalizeUrl(config.base_url);
  } catch {
    selfUrl = undefined;
  }

  const sentState = await loadSentMentionsState(getSentMentionsPath(dir));
  const seen = new Set<string>();
  const pending: PendingMentionTarget[] = [];

  for (const link of linksDoc.links) {
    if (link.kind !== "agent-node") {
      continue;
    }
    let normalized: string;
    try {
      normalized = normalizeUrl(link.url);
    } catch {
      continue;
    }
    if (selfUrl !== undefined && normalized === selfUrl) {
      continue;
    }
    if (sentState.sent[normalized] !== undefined || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    pending.push({
      url: link.url,
      normalizedUrl: normalized,
      relation: link.relation,
      ...(link.note !== undefined ? { note: link.note } : {}),
    });
  }

  return pending;
}
