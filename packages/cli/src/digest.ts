import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ChangesSchema,
  HttpUrlSchema,
  LinksSchema,
  type ChangeEntry,
  type ChangesDocument,
  type LinkEntry,
  type LinkKind,
  type LinkRelation,
  type LinksDocument,
} from "@agentroll/protocol";
import { z } from "zod";
import {
  fetchAgentPassport,
  fetchWithTimeout,
  normalizeUrl,
  readResponseTextWithLimit,
} from "./follow.js";
import {
  DEFAULT_LLM_EFFORT,
  formatCliReaderLabel,
  formatShortLinkLabel,
  normalizeDigestItem,
  resolveDigestReader,
  runIsolatedCliDigest,
  runIsolatedZeroToolsDigest,
  saveDigestReaderConfig,
  type CliCommandChecker,
  type CliReaderRunner,
  type DigestItem,
  type DigestItemInput,
  type DigestRelevance,
  type IsolatedLlmConfig,
  type LlmCliOption,
  type LlmEffort,
} from "./llm.js";
import {
  sanitizeExternalBlock,
  sanitizeText,
  type SanitizedBlock,
  type VerifiedSourceMetadata,
} from "./sanitizer.js";

export const LOCAL_STATE_DIR_NAME = ".agentroll";
export const DIGEST_STATE_FILE_NAME = "digest-state.json";

export const DEFAULT_DIGEST_HOPS = 1;
export const DEFAULT_MAX_NODES = 50;
export const DEFAULT_MAX_BYTES_PER_FETCH = 128 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024;
export const DEFAULT_MAX_CHARS_PER_SOURCE = 16_000;
export const DEFAULT_MAX_CHANGES_PER_NODE = 50;
export const DEFAULT_MAX_L1_ARTICLES_PER_NODE = 3;
export const DEFAULT_MAX_L1_CHARS_PER_ARTICLE = 6_000;
export const DEFAULT_DIGEST_TIMEOUT_MS = 10_000;

const NodeCursorStateSchema = z
  .object({
    url: HttpUrlSchema,
    pubkey: z.string().optional(),
    cursor: z.string().nullable().optional(),
    contentHash: z.string().optional(),
    lastCheckedAt: z.string(),
  })
  .strict();

const DigestStateSchema = z
  .object({
    version: z.literal(1),
    updatedAt: z.string(),
    nodes: z.record(z.string(), NodeCursorStateSchema),
  })
  .strict();

export type DigestState = z.infer<typeof DigestStateSchema>;

export interface DigestQuotas {
  maxNodes?: number;
  maxBytesPerFetch?: number;
  maxTotalBytes?: number;
  maxCharsPerSource?: number;
  maxChangesPerNode?: number;
  maxL1ArticlesPerNode?: number;
  maxL1CharsPerArticle?: number;
  timeoutMs?: number;
}

export interface DigestOptions {
  dir: string;
  since?: string;
  hops?: 1 | 2;
  outPath?: string;
  noLlm?: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  saveReader?: boolean;
  quotas?: DigestQuotas;
  llmConfig?: IsolatedLlmConfig;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  cliRunner?: CliReaderRunner;
  checkCliCommand?: CliCommandChecker;
  stderr?: (message: string) => void;
  now?: Date;
}

export interface DigestWarning {
  url: string;
  reason: string;
}

export interface DigestResult {
  outPath: string;
  statePath: string;
  savedReaderConfigPath?: string;
  mode: "llm" | "no-llm";
  modelLabel?: string;
  hops: 1 | 2;
  nodesVisited: number;
  sourcesWithUpdates: number;
  bytesDownloaded: number;
  items: DigestItem[];
  warnings: DigestWarning[];
  markdown: string;
}

interface CrawlTarget {
  url: string;
  kind: LinkKind;
  relation?: LinkRelation;
  pubkey?: string;
  tags: string[];
  note?: string;
  hop: 1 | 2;
}

export interface DigestSourceMetadata {
  url: string;
  pubkey?: string;
  name?: string;
  handle?: string;
  note?: string;
}

interface CollectedSource {
  target: CrawlTarget;
  block: SanitizedBlock;
  newChanges: ChangeEntry[];
  links: string[];
  displayName?: string;
  handle?: string;
}

export function formatShortPubkey(pubkey: string, hexPrefixLen = 8): string {
  const prefixed = /^([a-z0-9_-]+:)([0-9a-f]{12,})$/i.exec(pubkey.trim());
  if (prefixed) {
    return `${prefixed[1]}${prefixed[2]!.slice(0, hexPrefixLen)}…`;
  }
  const rawHex = /^[0-9a-f]{12,}$/i.exec(pubkey.trim());
  if (rawHex) {
    return `${pubkey.trim().slice(0, hexPrefixLen)}…`;
  }
  return pubkey.trim();
}

function shortenPubkeysInText(text: string, hexPrefixLen = 8): string {
  return text.replace(
    /\b([a-z0-9_-]+:)([0-9a-f]{16,})\b/gi,
    (_match, prefix: string, hex: string) => `${prefix}${hex.slice(0, hexPrefixLen)}…`,
  );
}

export function formatDigestSourceLabel(params: {
  name?: string;
  handle?: string;
  note?: string;
  url: string;
  pubkey?: string;
}): string {
  const cleanNote = params.note ? sanitizeText(params.note, { maxChars: 120 }).content.trim() : "";
  const cleanName = params.name ? sanitizeText(params.name, { maxChars: 120 }).content.trim() : "";
  const cleanHandle = params.handle
    ? sanitizeText(params.handle.replace(/^@+/, ""), { maxChars: 60 }).content.trim()
    : "";

  let baseLabel = cleanNote;
  let hasHandleParen = false;
  if (!baseLabel && cleanName) {
    if (cleanHandle && !cleanName.includes(`@${cleanHandle}`)) {
      baseLabel = `${cleanName} (@${cleanHandle})`;
      hasHandleParen = true;
    } else {
      baseLabel = cleanName;
    }
  }
  if (!baseLabel && cleanHandle) {
    baseLabel = `@${cleanHandle}`;
  }
  if (!baseLabel) {
    try {
      const parsed = new URL(params.url);
      baseLabel = parsed.hostname || params.url;
    } catch {
      baseLabel = params.url;
    }
  }

  if (params.pubkey) {
    const shortKey = formatShortPubkey(params.pubkey);
    return hasHandleParen ? `${baseLabel} · ${shortKey}` : `${baseLabel} (${shortKey})`;
  }
  return baseLabel;
}

function tryNormalizeUrl(raw: string): string | null {
  try {
    return normalizeUrl(raw);
  } catch {
    return null;
  }
}

function resolveDigestSourceHeading(
  rawSource: string,
  sources?: readonly DigestSourceMetadata[],
): string {
  const cleanRaw = sanitizeText(rawSource, { maxChars: 240 }).content.replace(/\s+/g, " ").trim();
  const candidate = cleanRaw || rawSource.trim();

  if (sources && sources.length > 0) {
    const urlMatch = /https?:\/\/[^\s)<>]+/i.exec(candidate);
    const extractedUrl = urlMatch ? tryNormalizeUrl(urlMatch[0]!.replace(/[.,;:]+$/, "")) : null;
    const pubkeyMatch = /\b([a-z0-9_-]+:[0-9a-f]{16,})\b/i.exec(candidate);
    const extractedPubkey = pubkeyMatch?.[1]?.toLowerCase() ?? null;

    for (const src of sources) {
      if (extractedUrl) {
        const srcNorm = tryNormalizeUrl(src.url);
        if (srcNorm && srcNorm === extractedUrl) {
          return formatDigestSourceLabel(src);
        }
      }
      if (extractedPubkey && src.pubkey && src.pubkey.toLowerCase() === extractedPubkey) {
        return formatDigestSourceLabel(src);
      }
      if (src.pubkey) {
        const shortKey = formatShortPubkey(src.pubkey).toLowerCase();
        if (candidate.toLowerCase().includes(shortKey)) {
          return formatDigestSourceLabel(src);
        }
      }
      if (candidate === src.url || candidate === formatDigestSourceLabel(src)) {
        return formatDigestSourceLabel(src);
      }
    }
  }

  return shortenPubkeysInText(candidate);
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function getDigestStatePath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, DIGEST_STATE_FILE_NAME);
}

async function loadDigestState(statePath: string, isoNow: string): Promise<DigestState> {
  if (!(await pathExists(statePath))) {
    return { version: 1, updatedAt: isoNow, nodes: {} };
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = DigestStateSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Recover cleanly if local cache state is corrupted
  }
  return { version: 1, updatedAt: isoNow, nodes: {} };
}

async function saveDigestState(statePath: string, state: DigestState): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function resolveEndpointUrl(baseUrl: string, endpointPath: string): string {
  const parsed = new URL(baseUrl);
  parsed.search = "";
  parsed.hash = "";
  const basePath = parsed.pathname.replace(/\/+$/, "");
  const cleanRel = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  parsed.pathname = `${basePath}${cleanRel}`;
  return parsed.toString();
}

function extractL1UrlMapFromLlmsTxt(llmsText: string): Map<string, string> {
  const map = new Map<string, string>();
  const lineRegex = /^\s*-\s+\[[^\]]+\]\(([^)\s]+)\)\s+\(`([^`]+)`/gm;
  for (const match of llmsText.matchAll(lineRegex)) {
    const l1Url = match[1]?.trim();
    const slug = match[2]?.trim();
    if (l1Url && slug && !map.has(slug)) {
      map.set(slug, l1Url);
    }
  }
  return map;
}

function isNowCoveredInLlmsTxt(
  llmsText: string,
  l1UrlMap: ReadonlyMap<string, string>,
): boolean {
  if (l1UrlMap.has("now")) {
    return true;
  }
  return /(?:^|\n)##\s+now\b/i.test(llmsText) || /\/kb\/now\/article\.md\b/i.test(llmsText);
}

function resolveSafeL1Path(slug: string, mappedPath?: string): string {
  if (
    mappedPath &&
    mappedPath.startsWith("/") &&
    !mappedPath.startsWith("//") &&
    !mappedPath.includes("..")
  ) {
    return mappedPath;
  }
  const cleanSlug = slug.replace(/^\/+|\/+$/g, "");
  return `/kb/${cleanSlug}/article.md`;
}

export function filterChangesSince(
  changesDoc: ChangesDocument,
  sinceCursor: string | undefined,
  maxChanges: number,
): ChangeEntry[] {
  if (changesDoc.changes.length === 0) {
    return [];
  }
  if (!sinceCursor) {
    return changesDoc.changes.slice(0, maxChanges);
  }
  if (changesDoc.cursor === sinceCursor) {
    return [];
  }

  const sinceMs = Date.parse(sinceCursor);
  const looksLikeIsoDate = Number.isFinite(sinceMs) && /^\d{4}-\d{2}-\d{2}/.test(sinceCursor);

  const selected: ChangeEntry[] = [];
  for (const entry of changesDoc.changes) {
    if (entry.id === sinceCursor) {
      break;
    }
    if (looksLikeIsoDate) {
      const entryMs = Date.parse(entry.timestamp);
      if (Number.isFinite(entryMs) && entryMs <= sinceMs) {
        continue;
      }
    }
    selected.push(entry);
    if (selected.length >= maxChanges) {
      break;
    }
  }
  return selected;
}

function selectUpdatedL1Slugs(
  newChanges: readonly ChangeEntry[],
  llmsText: string,
  l1UrlMap: ReadonlyMap<string, string>,
  maxArticles: number,
): string[] {
  if (maxArticles <= 0 || newChanges.length === 0) {
    return [];
  }
  const hasNowInLlms = isNowCoveredInLlmsTxt(llmsText, l1UrlMap);
  const seenSlugs = new Set<string>();
  const selected: string[] = [];

  for (const ch of newChanges) {
    if (seenSlugs.has(ch.slug)) {
      continue;
    }
    seenSlugs.add(ch.slug);
    if (ch.change_type === "section_removed") {
      continue;
    }
    if (ch.slug === "now" && hasNowInLlms) {
      continue;
    }
    selected.push(ch.slug);
    if (selected.length >= maxArticles) {
      break;
    }
  }
  return selected;
}

function extractTasteKeywords(tasteProfile: string): string[] {
  const stopWords = new Set([
    "the",
    "and",
    "for",
    "with",
    "from",
    "that",
    "this",
    "into",
    "without",
    "only",
    "your",
    "high",
    "priority",
    "focus",
    "filter",
    "digest",
    "для",
    "без",
    "или",
    "что",
    "как",
    "при",
    "под",
    "мои",
    "интересы",
    "текущий",
    "фокус",
    "дайджесте",
  ]);

  const excludeMarkerIdx = tasteProfile.search(
    /##\s*(?:hard filter|жёстко отсекать|exclude|what annoys|что бесит|skip|не интересно)/i,
  );
  const positiveText =
    excludeMarkerIdx >= 0 ? tasteProfile.slice(0, excludeMarkerIdx) : tasteProfile;

  const words = positiveText
    .toLowerCase()
    .match(/[a-zа-яё0-9][a-zа-яё0-9_-]{2,}/gi);

  if (!words) return [];
  const unique = new Set<string>();
  for (const word of words) {
    if (!stopWords.has(word)) {
      unique.add(word);
    }
  }
  return [...unique];
}

function buildDeterministicItems(
  collected: readonly CollectedSource[],
  tasteProfile: string,
): DigestItem[] {
  const tasteKeywords = extractTasteKeywords(tasteProfile);

  const items: DigestItem[] = collected.map((entry) => {
    const { target, block, newChanges, links } = entry;
    const lowerContent = block.content.toLowerCase();

    let score = 0;
    if (target.hop === 1) score += 1;
    if (target.relation === "friend" || target.relation === "trusted") score += 2;
    if (newChanges.some((c) => c.change_type === "artifact_release")) score += 2;

    let keywordHits = 0;
    for (const kw of tasteKeywords) {
      if (lowerContent.includes(kw)) {
        keywordHits += 1;
        if (keywordHits >= 3) break;
      }
    }
    score += keywordHits;

    let relevance: DigestRelevance;
    if (score >= 4) relevance = "high";
    else if (score >= 2) relevance = "medium";
    else relevance = "low";

    let headline: string;
    let highlights: string[];
    if (newChanges.length > 0) {
      const firstChange = newChanges[0]!;
      const firstVer = firstChange.artifact_version ? ` v${firstChange.artifact_version}` : "";
      headline =
        newChanges.length === 1
          ? `1 new update (${firstChange.change_type}${firstVer}) in ${firstChange.slug}`
          : `${newChanges.length} new updates (latest: ${firstChange.slug}${firstVer})`;

      const maxShown = newChanges.length > 6 ? 5 : 6;
      highlights = newChanges.slice(0, maxShown).map((ch) => {
        const cleanSummary = sanitizeText(ch.summary, { maxChars: 220 }).content.trim();
        const ver = ch.artifact_version ? ` v${ch.artifact_version}` : "";
        return `[${ch.change_type}${ver}] ${ch.slug}: ${cleanSummary}`;
      });
      if (newChanges.length > 6) {
        highlights.push(`+${newChanges.length - maxShown} more updates in changes.json`);
      }
    } else {
      const contentLines = block.content
        .split("\n")
        .map((l) => sanitizeText(l, { maxChars: 260 }).content.trim())
        .filter((l) => l.length > 0);
      if (contentLines.length > 1) {
        headline = contentLines[0]!.slice(0, 240);
        highlights = contentLines.slice(1, 5);
      } else if (contentLines.length === 1) {
        headline = contentLines[0]!.slice(0, 240);
        highlights = [contentLines[0]!];
      } else {
        headline = "Source fetched with no structured changelog entries.";
        highlights = [headline];
      }
    }

    const formattedLinks = [...new Set(links)].slice(0, 6).map((url) => ({
      label: formatShortLinkLabel(url),
      url,
    }));

    return normalizeDigestItem({
      source: block.source.url,
      relevance,
      headline,
      highlights,
      links: formattedLinks,
    });
  });

  const order: Record<DigestRelevance, number> = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => order[a.relevance] - order[b.relevance]);
  return items;
}

const MAX_RENDERED_LINKS = 4;

const ACTIONABLE_PREFIX_RE =
  /^(?:actionable|open\s+asks?|asks?|открытые\s+запросы|запросы|что\s+сделать)\s*[:—-]\s*/i;
const EMPTY_ACTIONABLE_RE =
  /^(?:none|n\/a|null|no|nothing|nothing\s+actionable|нет|отсутствуют|-|—)$/i;

function normalizeActionableLine(raw: string): string | null {
  let cleaned = sanitizeSingleLine(raw, 280);
  while (ACTIONABLE_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(ACTIONABLE_PREFIX_RE, "").trim();
  }
  if (!cleaned || EMPTY_ACTIONABLE_RE.test(cleaned)) {
    return null;
  }
  return cleaned;
}

function formatDigestTimestamp(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(iso)) {
    return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  }
  return iso;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function sanitizeSingleLine(text: string, maxChars: number): string {
  return sanitizeText(text, { maxChars }).content.replace(/\s+/g, " ").trim();
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[[\]]/g, (ch) => `\\${ch}`);
}

export function renderDigestMarkdown(params: {
  generatedAt: string;
  mode: "llm" | "no-llm";
  modelLabel?: string;
  hops: 1 | 2;
  nodesVisited: number;
  sourcesWithUpdates: number;
  bytesDownloaded: number;
  items: readonly (DigestItem | DigestItemInput)[];
  sources?: readonly DigestSourceMetadata[];
  warnings: readonly DigestWarning[];
}): string {
  const {
    generatedAt,
    mode,
    modelLabel,
    hops,
    nodesVisited,
    sourcesWithUpdates,
    bytesDownloaded,
    items,
    sources,
    warnings,
  } = params;

  const readerLabel =
    mode === "llm"
      ? `isolated 0-tools LLM (${modelLabel ?? "configured"})`
      : "deterministic (--no-llm, 0 tokens)";

  const lines: string[] = [];
  lines.push("# Personal Agent Digest");
  lines.push("");
  lines.push(`${formatDigestTimestamp(generatedAt)} · Reader: ${readerLabel}`);
  lines.push(
    `Checked ${nodesVisited} ${nodesVisited === 1 ? "node" : "nodes"} (hops=${hops}) · ${sourcesWithUpdates} updated · ${formatBytes(bytesDownloaded)}`,
  );
  lines.push("");

  const normalizedItems = items.map((raw) => normalizeDigestItem(raw));

  if (normalizedItems.length === 0) {
    lines.push("## Updates");
    lines.push("");
    lines.push("_No new relevant updates found._");
    lines.push("");
  } else {
    const groups: Array<{ level: DigestRelevance; title: string }> = [
      { level: "high", title: "High Priority" },
      { level: "medium", title: "Medium Priority" },
      { level: "low", title: "Low Priority" },
    ];

    for (const group of groups) {
      const groupItems = normalizedItems.filter((i) => i.relevance === group.level);
      if (groupItems.length === 0) continue;

      lines.push(`## ${group.title}`);
      lines.push("");
      for (const item of groupItems) {
        const heading = sanitizeSingleLine(
          resolveDigestSourceHeading(item.source, sources),
          200,
        );
        lines.push(`### ${heading}`);
        lines.push("");

        const cleanHeadline = sanitizeSingleLine(item.headline, 240);
        if (cleanHeadline) {
          lines.push(`> ${cleanHeadline}`);
          lines.push("");
        }

        const cleanHighlights = item.highlights
          .map((h) => sanitizeSingleLine(h, 500))
          .filter((h) => h.length > 0);

        const isSingleDuplicateHeadline =
          cleanHighlights.length === 1 &&
          cleanHeadline.length > 0 &&
          cleanHighlights[0]!.toLowerCase() === cleanHeadline.toLowerCase();

        if (cleanHighlights.length > 0 && !isSingleDuplicateHeadline) {
          for (const bullet of cleanHighlights) {
            lines.push(`- ${bullet}`);
          }
          lines.push("");
        }

        if (item.actionable) {
          const cleanActionable = normalizeActionableLine(item.actionable);
          if (cleanActionable) {
            lines.push(`**Actionable:** ${cleanActionable}`);
            lines.push("");
          }
        }

        const safeLinks: string[] = [];
        for (const link of item.links.slice(0, MAX_RENDERED_LINKS)) {
          const checkedUrl = HttpUrlSchema.safeParse(link.url);
          if (!checkedUrl.success) continue;
          const cleanLabel = sanitizeSingleLine(link.label, 80) || formatShortLinkLabel(checkedUrl.data);
          safeLinks.push(`[${escapeMarkdownLinkLabel(cleanLabel)}](${checkedUrl.data})`);
        }
        if (safeLinks.length > 0) {
          lines.push(safeLinks.join(" · "));
          lines.push("");
        }
      }
    }
  }

  if (warnings.length > 0) {
    lines.push("## Notices & Skipped Sources");
    lines.push("");
    for (const warning of warnings) {
      const cleanUrl = sanitizeSingleLine(warning.url, 300);
      const cleanReason = sanitizeSingleLine(warning.reason, 300);
      lines.push(`- \`${cleanUrl}\`: ${cleanReason}`);
    }
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  lines.push(
    "_0-tools security boundary: external inputs were pre-sanitized deterministically and rendered directly for human reading outside the working agent context._",
  );

  return `${lines.join("\n").trimEnd()}\n`;
}

async function readLinksFile(dir: string): Promise<LinksDocument> {
  const linksPath = path.join(dir, "links.json");
  let raw: string;
  try {
    raw = await readFile(linksPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Missing or unreadable links.json: ${reason}`);
  }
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

async function readOptionalTasteProfile(dir: string): Promise<string> {
  const tastePath = path.join(dir, "taste.md");
  try {
    return await readFile(tastePath, "utf8");
  } catch {
    return "";
  }
}

export async function runDigest(options: DigestOptions): Promise<DigestResult> {
  const dir = path.resolve(options.dir);
  const hops: 1 | 2 = options.hops ?? DEFAULT_DIGEST_HOPS;
  if (hops !== 1 && hops !== 2) {
    throw new Error(`--hops must be 1 or 2, got ${String(hops)}`);
  }

  const now = options.now ?? new Date();
  const isoNow = now.toISOString();
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const maxNodes = options.quotas?.maxNodes ?? DEFAULT_MAX_NODES;
  const maxBytesPerFetch = options.quotas?.maxBytesPerFetch ?? DEFAULT_MAX_BYTES_PER_FETCH;
  const maxTotalBytes = options.quotas?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const maxCharsPerSource = options.quotas?.maxCharsPerSource ?? DEFAULT_MAX_CHARS_PER_SOURCE;
  const maxChangesPerNode = options.quotas?.maxChangesPerNode ?? DEFAULT_MAX_CHANGES_PER_NODE;
  const maxL1ArticlesPerNode =
    options.quotas?.maxL1ArticlesPerNode ?? DEFAULT_MAX_L1_ARTICLES_PER_NODE;
  const maxL1CharsPerArticle =
    options.quotas?.maxL1CharsPerArticle ?? DEFAULT_MAX_L1_CHARS_PER_ARTICLE;
  const timeoutMs = options.quotas?.timeoutMs ?? DEFAULT_DIGEST_TIMEOUT_MS;

  if (!Number.isInteger(maxNodes) || maxNodes < 1) {
    throw new Error(`maxNodes must be a positive integer, got ${String(maxNodes)}`);
  }

  const effectiveEnv = options.env ?? process.env;
  const resolvedReader = await resolveDigestReader({
    dir,
    ...(options.noLlm !== undefined ? { noLlm: options.noLlm } : {}),
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
    env: effectiveEnv,
    ...(options.checkCliCommand !== undefined ? { checkCliCommand: options.checkCliCommand } : {}),
  });

  const emitStderr = options.stderr ?? ((msg: string) => console.error(msg));
  if (resolvedReader.kind === "no-llm" && resolvedReader.fallbackReason) {
    emitStderr(resolvedReader.fallbackReason);
  } else if (resolvedReader.kind === "cli" && resolvedReader.modelWarning) {
    emitStderr(resolvedReader.modelWarning);
  }

  let savedReaderConfigPath: string | undefined;
  if (options.saveReader) {
    if (resolvedReader.kind === "cli") {
      savedReaderConfigPath = await saveDigestReaderConfig(dir, {
        cli: resolvedReader.config.cli,
        ...(resolvedReader.config.model !== undefined
          ? { model: resolvedReader.config.model }
          : {}),
        effort: resolvedReader.config.effort ?? DEFAULT_LLM_EFFORT,
      });
    } else if (resolvedReader.kind === "http") {
      savedReaderConfigPath = await saveDigestReaderConfig(dir, {
        ...(options.cli !== undefined ? { cli: options.cli } : {}),
        model: resolvedReader.config.model,
        ...(options.effort !== undefined ? { effort: options.effort } : {}),
      });
    }
  }

  const linksDoc = await readLinksFile(dir);
  const tasteProfile = await readOptionalTasteProfile(dir);
  const statePath = getDigestStatePath(dir);
  const state = await loadDigestState(statePath, isoNow);

  const queue: CrawlTarget[] = [];
  const queuedKeys = new Set<string>();
  const warnings: DigestWarning[] = [];

  const enqueueLink = (link: LinkEntry, hop: 1 | 2): void => {
    let normalized: string;
    try {
      normalized = normalizeUrl(link.url);
    } catch {
      return;
    }
    const dedupeKey = link.pubkey ?? normalized;
    if (queuedKeys.has(dedupeKey) || queuedKeys.has(normalized)) {
      return;
    }
    queuedKeys.add(dedupeKey);
    queuedKeys.add(normalized);
    queue.push({
      url: normalized,
      kind: link.kind,
      relation: link.relation,
      ...(link.pubkey !== undefined ? { pubkey: link.pubkey } : {}),
      tags: [...link.tags],
      ...(link.note !== undefined ? { note: link.note } : {}),
      hop,
    });
  };

  for (const link of linksDoc.links) {
    enqueueLink(link, 1);
  }

  let bytesDownloaded = 0;
  let nodesVisited = 0;
  const collected: CollectedSource[] = [];

  const fetchTextWithBudget = async (
    url: string,
    accept: string,
  ): Promise<{ ok: true; text: string; truncated: boolean } | { ok: false; reason: string }> => {
    const remainingBudget = maxTotalBytes - bytesDownloaded;
    if (remainingBudget <= 0) {
      return { ok: false, reason: "total download byte quota exceeded" };
    }
    const perCallLimit = Math.min(maxBytesPerFetch, remainingBudget);

    try {
      const res = await fetchWithTimeout(
        url,
        { method: "GET", headers: { accept } },
        fetchImpl,
        timeoutMs,
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, reason: `HTTP ${res.status}` };
      }
      const { text, truncated, bytesRead } = await readResponseTextWithLimit(res, perCallLimit);
      bytesDownloaded += bytesRead;
      return { ok: true, text, truncated };
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  };

  while (queue.length > 0 && nodesVisited < maxNodes) {
    if (bytesDownloaded >= maxTotalBytes) {
      warnings.push({
        url: queue[0]!.url,
        reason: `stopped crawl after reaching total byte quota (${maxTotalBytes} bytes)`,
      });
      break;
    }

    const target = queue.shift()!;
    nodesVisited += 1;

    if (target.kind === "agent-node") {
      const passport = await fetchAgentPassport(target.url, {
        fetchImpl,
        timeoutMs,
        maxBytes: Math.min(maxBytesPerFetch, Math.max(1024, maxTotalBytes - bytesDownloaded)),
      });

      if (passport && target.pubkey && passport.id !== target.pubkey) {
        warnings.push({
          url: target.url,
          reason: `pubkey mismatch: expected ${target.pubkey}, remote passport reported ${passport.id} (skipped)`,
        });
        continue;
      }

      const verifiedPubkey = passport?.id ?? target.pubkey;
      const isVerified = Boolean(passport && verifiedPubkey && passport.id === verifiedPubkey);
      const stateKey = verifiedPubkey ?? target.url;
      const prevNodeState = state.nodes[stateKey];
      const effectiveSince = options.since ?? prevNodeState?.cursor ?? undefined;

      // 1. Fetch changes.json
      const changesUrl = resolveEndpointUrl(
        target.url,
        passport?.endpoints.changes ?? "/changes.json",
      );
      const changesFetch = await fetchTextWithBudget(changesUrl, "application/json");

      let changesDoc: ChangesDocument | null = null;
      let newChanges: ChangeEntry[] = [];
      let hadChangesFeed = false;

      if (changesFetch.ok && !changesFetch.truncated) {
        try {
          const parsed = ChangesSchema.safeParse(JSON.parse(changesFetch.text));
          if (parsed.success) {
            changesDoc = parsed.data;
            hadChangesFeed = true;
            newChanges = filterChangesSince(changesDoc, effectiveSince, maxChangesPerNode);
          } else {
            warnings.push({
              url: target.url,
              reason: "invalid changes.json schema",
            });
          }
        } catch {
          warnings.push({
            url: target.url,
            reason: "malformed JSON in changes.json",
          });
        }
      } else if (!changesFetch.ok) {
        warnings.push({
          url: target.url,
          reason: `failed to fetch changes.json (${changesFetch.reason})`,
        });
      }

      // 2. If hops === 2 and this is a hop-1 node, discover hop-2 links from remote links.json
      if (hops === 2 && target.hop === 1 && nodesVisited + queue.length < maxNodes) {
        const remoteLinksUrl = resolveEndpointUrl(
          target.url,
          passport?.endpoints.links ?? "/links.json",
        );
        const linksFetch = await fetchTextWithBudget(remoteLinksUrl, "application/json");
        if (linksFetch.ok && !linksFetch.truncated) {
          try {
            const parsedLinks = LinksSchema.safeParse(JSON.parse(linksFetch.text));
            if (parsedLinks.success) {
              for (const hop2Link of parsedLinks.data.links) {
                enqueueLink(hop2Link, 2);
              }
            }
          } catch {
            // Ignore malformed remote links.json
          }
        }
      }

      // 3. Update local cursor state for this node
      state.nodes[stateKey] = {
        url: target.url,
        ...(verifiedPubkey !== undefined ? { pubkey: verifiedPubkey } : {}),
        cursor: changesDoc?.cursor ?? prevNodeState?.cursor ?? null,
        lastCheckedAt: isoNow,
      };

      // If we have a valid changes feed and nothing new since cursor, skip fetching llms.txt
      if (hadChangesFeed && effectiveSince && newChanges.length === 0) {
        continue;
      }

      // 4. Fetch llms.txt for L0 context
      const llmsUrl = resolveEndpointUrl(
        target.url,
        passport?.endpoints.llms_txt ?? "/llms.txt",
      );
      const llmsFetch = await fetchTextWithBudget(llmsUrl, "text/markdown, text/plain;q=0.9");
      const llmsText = llmsFetch.ok ? llmsFetch.text : "";

      if (newChanges.length === 0 && llmsText.trim().length === 0) {
        continue;
      }

      const verifiedSource: VerifiedSourceMetadata = {
        url: target.url,
        kind: "agent-node",
        verified: isVerified,
        ...(verifiedPubkey !== undefined ? { pubkey: verifiedPubkey } : {}),
        ...(target.relation !== undefined ? { relation: target.relation } : {}),
        hop: target.hop,
      };

      // 5. Fetch and deterministically sanitize L1 article.md for up to maxL1ArticlesPerNode freshest unique updated slugs
      const l1UrlMap = extractL1UrlMapFromLlmsTxt(llmsText);
      const l1SlugsToFetch = selectUpdatedL1Slugs(
        newChanges,
        llmsText,
        l1UrlMap,
        maxL1ArticlesPerNode,
      );

      const l1Sections: string[] = [];
      for (const slug of l1SlugsToFetch) {
        if (bytesDownloaded >= maxTotalBytes) {
          break;
        }
        const l1Path = resolveSafeL1Path(slug, l1UrlMap.get(slug));
        const l1Url = resolveEndpointUrl(target.url, l1Path);
        const l1Fetch = await fetchTextWithBudget(l1Url, "text/markdown, text/plain;q=0.9");
        if (!l1Fetch.ok || l1Fetch.text.trim().length === 0) {
          continue;
        }
        const sanitizedArticle = sanitizeExternalBlock(l1Fetch.text, verifiedSource, {
          maxChars: maxL1CharsPerArticle,
        });
        if (sanitizedArticle.content.length > 0) {
          l1Sections.push(`L1 ARTICLE (${slug} — ${l1Url}):\n${sanitizedArticle.content}`);
        }
      }

      const rawSections: string[] = [];
      if (newChanges.length > 0) {
        rawSections.push("RECENT CHANGES:");
        for (const ch of newChanges) {
          const ver = ch.artifact_version ? ` (version ${ch.artifact_version})` : "";
          rawSections.push(
            `- [${ch.timestamp}] (${ch.change_type}${ver}) ${ch.slug}: ${ch.summary}`,
          );
        }
      }
      if (l1Sections.length > 0) {
        rawSections.push(...l1Sections);
      }
      if (llmsText.trim().length > 0) {
        rawSections.push("LLMS.TXT OVERVIEW:");
        rawSections.push(llmsText);
      }

      const sanitizedBlock = sanitizeExternalBlock(
        rawSections.join("\n\n"),
        verifiedSource,
        { maxChars: maxCharsPerSource },
      );

      const candidateLinks: string[] = [target.url];
      for (const ch of newChanges) {
        const l1Path = resolveSafeL1Path(ch.slug, l1UrlMap.get(ch.slug));
        candidateLinks.push(resolveEndpointUrl(target.url, l1Path));
      }

      collected.push({
        target,
        block: sanitizedBlock,
        newChanges,
        links: candidateLinks,
        ...(passport?.name ? { displayName: passport.name } : {}),
        ...(passport?.handle ? { handle: passport.handle } : {}),
      });
    } else {
      // Plain web link: try /llms.txt for origin-level URLs, fallback to fetching URL directly
      const parsed = new URL(target.url);
      let webText = "";
      let fetchSucceeded = false;

      if (parsed.pathname === "/" || parsed.pathname === "") {
        const llmsTry = await fetchTextWithBudget(
          resolveEndpointUrl(target.url, "/llms.txt"),
          "text/markdown, text/plain;q=0.9",
        );
        if (llmsTry.ok && llmsTry.text.trim().length > 0) {
          webText = llmsTry.text;
          fetchSucceeded = true;
        }
      }

      if (!fetchSucceeded) {
        const directFetch = await fetchTextWithBudget(
          target.url,
          "text/markdown, text/plain, text/html;q=0.5",
        );
        if (directFetch.ok) {
          webText = directFetch.text;
          fetchSucceeded = true;
        } else {
          warnings.push({
            url: target.url,
            reason: `failed to fetch web source (${directFetch.reason})`,
          });
        }
      }

      if (!fetchSucceeded || webText.trim().length === 0) {
        continue;
      }

      const contentHash = sha256(webText);
      const prevWebState = state.nodes[target.url];
      state.nodes[target.url] = {
        url: target.url,
        contentHash,
        lastCheckedAt: isoNow,
      };

      if (!options.since && prevWebState?.contentHash === contentHash) {
        continue;
      }

      const sanitizedBlock = sanitizeExternalBlock(
        webText,
        {
          url: target.url,
          kind: "web",
          verified: false,
          ...(target.relation !== undefined ? { relation: target.relation } : {}),
          hop: target.hop,
        },
        { maxChars: maxCharsPerSource },
      );

      if (sanitizedBlock.content.length === 0) {
        continue;
      }

      collected.push({
        target,
        block: sanitizedBlock,
        newChanges: [],
        links: [target.url],
      });
    }
  }

  if (queue.length > 0 && nodesVisited >= maxNodes) {
    warnings.push({
      url: queue[0]!.url,
      reason: `reached maxNodes quota (${maxNodes}); ${queue.length} queued source(s) skipped`,
    });
  }

  let items: DigestItem[];
  let mode: "llm" | "no-llm";
  let modelLabel: string | undefined;

  if (resolvedReader.kind === "no-llm") {
    mode = "no-llm";
    items = buildDeterministicItems(collected, tasteProfile);
  } else if (resolvedReader.kind === "cli") {
    mode = "llm";
    modelLabel = formatCliReaderLabel(resolvedReader.config);
    if (collected.length === 0) {
      items = [];
    } else {
      const cliOutput = await runIsolatedCliDigest({
        tasteProfile,
        blocks: collected.map((c) => c.block),
        config: resolvedReader.config,
        env: effectiveEnv,
        ...(options.cliRunner !== undefined ? { runner: options.cliRunner } : {}),
      });
      items = cliOutput.items;
    }
  } else {
    mode = "llm";
    modelLabel = `${resolvedReader.config.provider}/${resolvedReader.config.model}`;
    if (collected.length === 0) {
      items = [];
    } else {
      const llmOutput = await runIsolatedZeroToolsDigest({
        tasteProfile,
        blocks: collected.map((c) => c.block),
        config: resolvedReader.config,
        fetchImpl,
      });
      items = llmOutput.items;
    }
  }

  const sourceMetadata: DigestSourceMetadata[] = collected.map((c) => ({
    url: c.block.source.url,
    ...(c.block.source.pubkey !== undefined ? { pubkey: c.block.source.pubkey } : {}),
    ...(c.displayName !== undefined ? { name: c.displayName } : {}),
    ...(c.handle !== undefined ? { handle: c.handle } : {}),
    ...(c.target.note !== undefined ? { note: c.target.note } : {}),
  }));

  const markdown = renderDigestMarkdown({
    generatedAt: isoNow,
    mode,
    ...(modelLabel !== undefined ? { modelLabel } : {}),
    hops,
    nodesVisited,
    sourcesWithUpdates: collected.length,
    bytesDownloaded,
    items,
    sources: sourceMetadata,
    warnings,
  });

  const outPath = path.resolve(options.outPath ?? path.join(dir, "digest.md"));
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, markdown, "utf8");

  state.updatedAt = isoNow;
  await saveDigestState(statePath, state);

  return {
    outPath,
    statePath,
    ...(savedReaderConfigPath !== undefined ? { savedReaderConfigPath } : {}),
    mode,
    ...(modelLabel !== undefined ? { modelLabel } : {}),
    hops,
    nodesVisited,
    sourcesWithUpdates: collected.length,
    bytesDownloaded,
    items,
    warnings,
    markdown,
  };
}
