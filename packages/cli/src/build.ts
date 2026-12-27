import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  AgentConfigSchema,
  AgentEndpointsSchema,
  AgentPassportSchema,
  AntiSpamSchema,
  ChangesSchema,
  IndexSchema,
  IsoDateTimeSchema,
  KbMetaSchema,
  LinksSchema,
  PROTOCOL_VERSION,
  SlugSchema,
  TrustedHop1Schema,
  parseChangelogJsonl,
  type AgentConfig,
  type AgentPassport,
  type ChangeEntry,
  type ChangesDocument,
  type IndexDocument,
  type IndexEntry,
  type KbMeta,
  type LinksDocument,
  type TrustedHop1Document,
  type TrustedHop1Entry,
} from "@agentroll/protocol";
import { DlpViolationError, scanNodeForDlp } from "./dlp.js";
import {
  INDEX_I18N,
  SUPPORTED_INDEX_LANGS,
  buildClientI18nBundle,
  formatI18nTemplate,
  serializeJsonForScript,
} from "./index-i18n.js";
import { loadNodeKeys } from "./keys.js";

export interface BuildNodeOptions {
  dir: string;
  outDir?: string;
  /** Optional ISO-8601 timestamp override for deterministic snapshots. */
  timestamp?: string;
}

export interface BuildNodeResult {
  dir: string;
  outDir: string;
  buildTimestamp: string;
  entriesCount: number;
  changesCount: number;
  trustedHop1Count: number;
  dlpFilesScanned: number;
  hasInvite: boolean;
  filesWritten: string[];
}

interface ChapterFile {
  relPath: string; // POSIX path relative to full/, e.g. "index.md" or "sub/ch1.md"
  url: string; // e.g. "/kb/projects/example/full/index.md"
  content: string;
}

interface DiscoveredEntry {
  slug: string;
  meta: KbMeta;
  articleMd: string;
  chapters: ChapterFile[];
  fullMd?: string;
  isTopLevelNow?: boolean;
  fileUpdatedAt?: string;
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function ensureTrailingNewline(text: string): string {
  const normalized = normalizeNewlines(text);
  return normalized.endsWith("\n") ? normalized : `${normalized}\n`;
}

/**
 * Deterministic approximate token count (~4 UTF-8 bytes per token).
 */
export function estimateTokensApprox(text: string): number {
  const byteLen = Buffer.byteLength(text, "utf8");
  if (byteLen === 0) return 0;
  return Math.max(1, Math.ceil(byteLen / 4));
}

async function getFileMtimeIso(targetPath: string): Promise<string | undefined> {
  try {
    const st = await stat(targetPath);
    if (!st.isFile()) return undefined;
    return st.mtime.toISOString();
  } catch {
    return undefined;
  }
}

async function isFile(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readJsonFile(filePath: string, displayName: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Missing or unreadable ${displayName}: ${reason}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in ${displayName}: ${reason}`);
  }
}

function formatZodIssues(issues: ReadonlyArray<{ path: (string | number)[]; message: string }>): string {
  return issues
    .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
    .join("; ");
}

async function collectMarkdownFilesRecursive(
  baseDir: string,
  currentDir: string,
  out: string[],
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => cmpLex(a.name, b.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      await collectMarkdownFilesRecursive(baseDir, fullPath, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
      out.push(toPosix(path.relative(baseDir, fullPath)));
    }
  }
}

function sortChapterRelPaths(paths: string[]): string[] {
  return [...paths].sort((a, b) => {
    const aIsRootIndex = a === "index.md";
    const bIsRootIndex = b === "index.md";
    if (aIsRootIndex && !bIsRootIndex) return -1;
    if (!aIsRootIndex && bIsRootIndex) return 1;
    return cmpLex(a, b);
  });
}

function compileFullMarkdown(chapters: readonly ChapterFile[]): string {
  const parts = chapters.map((ch) => normalizeNewlines(ch.content).trim()).filter((p) => p.length > 0);
  if (parts.length === 0) return "";
  return `${parts.join("\n\n---\n\n")}\n`;
}

function isDateMetadataLine(line: string): boolean {
  const cleaned = line
    .replace(/^>+\s*/, "")
    .replace(/^[*_`~\s]+/, "")
    .replace(/[*_`~\s]+$/, "")
    .trim();
  if (cleaned.length === 0) return false;
  return /^(?:обновлено|последнее\s+обновление|дата(?:\s+обновления)?|updated|last\s+updated|date)\s*[:—–-]\s*.+$/i.test(
    cleaned,
  );
}

export function extractMarkdownHeadingAndBrief(md: string): { title: string; brief: string } {
  const lines = normalizeNewlines(md).split("\n");
  let title = "Now";
  let foundHeading = false;
  const paragraphLines: string[] = [];
  let inParagraph = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!foundHeading && /^#\s+/.test(trimmed)) {
      title = trimmed.replace(/^#\s+/, "").trim() || "Now";
      foundHeading = true;
      continue;
    }
    if (trimmed.length === 0) {
      if (inParagraph) break;
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (inParagraph) break;
      continue;
    }
    if (!inParagraph && isDateMetadataLine(trimmed)) {
      continue;
    }
    inParagraph = true;
    paragraphLines.push(trimmed);
  }

  const rawBrief = paragraphLines.join(" ").trim() || "Current focus and status.";
  const brief = rawBrief.length > 1000 ? `${rawBrief.slice(0, 997)}...` : rawBrief;
  return {
    title: title.slice(0, 200),
    brief,
  };
}

async function discoverKbEntries(kbDir: string): Promise<DiscoveredEntry[]> {
  if (!(await isDirectory(kbDir))) {
    return [];
  }

  const discovered: DiscoveredEntry[] = [];

  async function walk(currentDir: string): Promise<void> {
    const relFromKb = toPosix(path.relative(kbDir, currentDir));
    const hasMeta = relFromKb.length > 0 && (await isFile(path.join(currentDir, "meta.json")));
    const hasArticle = relFromKb.length > 0 && (await isFile(path.join(currentDir, "article.md")));

    if (hasMeta || hasArticle) {
      if (!hasMeta) {
        throw new Error(`Missing meta.json for KB entry "${relFromKb}"`);
      }
      if (!hasArticle) {
        throw new Error(`Missing article.md for KB entry "${relFromKb}"`);
      }

      const slugCheck = SlugSchema.safeParse(relFromKb);
      if (!slugCheck.success) {
        throw new Error(
          `Invalid KB directory slug "kb/${relFromKb}": ${formatZodIssues(slugCheck.error.issues)}`,
        );
      }
      const slug = slugCheck.data;

      const rawMeta = await readJsonFile(
        path.join(currentDir, "meta.json"),
        `kb/${slug}/meta.json`,
      );
      const metaCheck = KbMetaSchema.safeParse(rawMeta);
      if (!metaCheck.success) {
        throw new Error(
          `Invalid kb/${slug}/meta.json: ${formatZodIssues(metaCheck.error.issues)}`,
        );
      }
      const meta = metaCheck.data;
      if (meta.slug !== undefined && meta.slug !== slug) {
        throw new Error(
          `Slug mismatch in kb/${slug}/meta.json: expected "${slug}", got "${meta.slug}"`,
        );
      }

      const articlePath = path.join(currentDir, "article.md");
      const metaPath = path.join(currentDir, "meta.json");
      const articleMd = ensureTrailingNewline(await readFile(articlePath, "utf8"));
      const entryMtimes: string[] = [];
      const metaMtime = await getFileMtimeIso(metaPath);
      if (metaMtime) entryMtimes.push(metaMtime);
      const articleMtime = await getFileMtimeIso(articlePath);
      if (articleMtime) entryMtimes.push(articleMtime);

      const chapters: ChapterFile[] = [];
      let fullMd: string | undefined;

      const fullDir = path.join(currentDir, "full");
      if (await isDirectory(fullDir)) {
        const chapterRelPaths: string[] = [];
        await collectMarkdownFilesRecursive(fullDir, fullDir, chapterRelPaths);
        const orderedRelPaths = sortChapterRelPaths(chapterRelPaths);

        for (const chRel of orderedRelPaths) {
          const chPath = path.join(fullDir, chRel);
          const content = ensureTrailingNewline(await readFile(chPath, "utf8"));
          const chMtime = await getFileMtimeIso(chPath);
          if (chMtime) entryMtimes.push(chMtime);
          chapters.push({
            relPath: chRel,
            url: `/kb/${slug}/full/${chRel}`,
            content,
          });
        }

        if (chapters.length > 0) {
          fullMd = compileFullMarkdown(chapters);
        }
      }

      const fullMdPath = path.join(currentDir, "full.md");
      if (fullMd === undefined && (await isFile(fullMdPath))) {
        fullMd = ensureTrailingNewline(await readFile(fullMdPath, "utf8"));
        const fullMtime = await getFileMtimeIso(fullMdPath);
        if (fullMtime) entryMtimes.push(fullMtime);
      }

      const fileUpdatedAt = entryMtimes.length > 0 ? maxIsoTimestamp(entryMtimes) : undefined;

      discovered.push({
        slug,
        meta,
        articleMd,
        chapters,
        ...(fullMd !== undefined ? { fullMd } : {}),
        ...(fileUpdatedAt !== undefined ? { fileUpdatedAt } : {}),
      });
      return;
    }

    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => cmpLex(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (entry.isDirectory()) {
        await walk(path.join(currentDir, entry.name));
      }
    }
  }

  await walk(kbDir);

  // Support top-level kb/now.md when kb/now/meta.json does not exist
  const hasExplicitNow = discovered.some((entry) => entry.slug === "now");
  const topLevelNowPath = path.join(kbDir, "now.md");
  if (!hasExplicitNow && (await isFile(topLevelNowPath))) {
    const nowContent = ensureTrailingNewline(await readFile(topLevelNowPath, "utf8"));
    const nowMtime = await getFileMtimeIso(topLevelNowPath);
    const { title, brief } = extractMarkdownHeadingAndBrief(nowContent);
    const synthesizedMeta = KbMetaSchema.parse({
      slug: "now",
      type: "now",
      title,
      tags: ["now"],
      brief,
      artifacts: [],
      open_to: [],
    });
    discovered.push({
      slug: "now",
      meta: synthesizedMeta,
      articleMd: nowContent,
      chapters: [],
      isTopLevelNow: true,
      ...(nowMtime !== undefined ? { fileUpdatedAt: nowMtime } : {}),
    });
  }

  // Deterministic order: "now" first, then slug lexicographical ascending
  discovered.sort((a, b) => {
    if (a.slug === "now" && b.slug !== "now") return -1;
    if (a.slug !== "now" && b.slug === "now") return 1;
    return cmpLex(a.slug, b.slug);
  });

  return discovered;
}

function maxIsoTimestamp(candidates: readonly string[]): string {
  let best: string | undefined;
  let bestMs = Number.NEGATIVE_INFINITY;

  for (const iso of candidates) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) continue;
    if (ms > bestMs || (ms === bestMs && (best === undefined || iso > best))) {
      bestMs = ms;
      best = iso;
    }
  }

  return best ?? "1970-01-01T00:00:00.000Z";
}

function sortChangesNewestFirst(entries: readonly ChangeEntry[]): ChangeEntry[] {
  return entries
    .map((entry, idx) => ({ entry, idx, ms: Date.parse(entry.timestamp) }))
    .sort((a, b) => {
      if (b.ms !== a.ms) return b.ms - a.ms;
      // Tie-breaker: later append in changelog.jsonl comes first
      return b.idx - a.idx;
    })
    .map((item) => item.entry);
}

function buildTrustedHop1Snapshot(
  links: LinksDocument,
  generatedAt: string,
): TrustedHop1Document {
  const byPubkey = new Map<string, TrustedHop1Entry>();

  const candidates = links.links
    .filter(
      (link): link is typeof link & { pubkey: string; relation: "friend" | "trusted" } =>
        (link.relation === "friend" || link.relation === "trusted") &&
        typeof link.pubkey === "string",
    )
    .sort((a, b) => {
      const pkCmp = cmpLex(a.pubkey, b.pubkey);
      if (pkCmp !== 0) return pkCmp;
      return cmpLex(a.url, b.url);
    });

  for (const link of candidates) {
    if (!byPubkey.has(link.pubkey)) {
      byPubkey.set(link.pubkey, {
        pubkey: link.pubkey,
        url: link.url,
        relation: link.relation,
        tags: [...link.tags],
      });
    }
  }

  const pubkeys = [...byPubkey.keys()].sort(cmpLex);
  const entries = pubkeys.map((pk) => byPubkey.get(pk)!);

  return TrustedHop1Schema.parse({
    generated_at: generatedAt,
    pubkeys,
    entries,
  });
}

function renderLlmsTxt(params: {
  passport: AgentPassport;
  index: IndexDocument;
  changes: ChangesDocument;
  hasInvite: boolean;
}): string {
  const { passport, index, changes, hasInvite } = params;
  const lines: string[] = [];

  lines.push(`# ${passport.name}`);
  lines.push("");
  lines.push(
    `> Personal agent knowledge base node (@${passport.handle}) — ${passport.base_url}`,
  );
  lines.push(`> Agent ID: ${passport.id}`);
  lines.push(`> Protocol: v${passport.protocol_version} | Updated: ${passport.updated_at}`);
  lines.push("");

  lines.push("## Node Endpoints");
  lines.push("- [Agent Passport](/.well-known/agent.json): Machine-readable node identity, keys, endpoints, offers & asks");
  lines.push(`- [Structured Index (L0)](${passport.endpoints.index}): Full JSON catalog with tags, artifacts, and L2 token estimates`);
  lines.push(`- [Changes Feed](${passport.endpoints.changes}): Incremental changelog (${changes.changes.length} entries, cursor: ${changes.cursor ?? "none"})`);
  lines.push(`- [Links Graph](${passport.endpoints.links}): Recommendations and Web of Trust links`);
  lines.push(`- [Full Dump (L2)](${passport.endpoints.llms_full_txt}): Complete knowledge base text in a single file`);
  if (hasInvite) {
    lines.push("- [Invite](/invite.md): Overview and onboarding guide for new readers and agents");
  }
  lines.push("");

  if (passport.offers.length > 0) {
    lines.push("## Offers");
    for (const offer of passport.offers) {
      lines.push(`- ${offer}`);
    }
    lines.push("");
  }

  if (passport.asks.length > 0) {
    lines.push("## Asks");
    for (const ask of passport.asks) {
      lines.push(`- ${ask}`);
    }
    lines.push("");
  }

  lines.push("## Knowledge Base");
  if (index.entries.length === 0) {
    lines.push("- _(No entries published yet)_");
  } else {
    for (const entry of index.entries) {
      const tagsSuffix = entry.tags.length > 0 ? ` [${entry.tags.join(", ")}]` : "";
      lines.push(`- [${entry.title}](${entry.l1_url}) (\`${entry.slug}\`, type: \`${entry.type}\`)${tagsSuffix}: ${entry.brief}`);
      if (entry.l2_url) {
        const tokInfo =
          entry.l2_tokens_approx !== undefined
            ? ` (~${entry.l2_tokens_approx} tokens)`
            : "";
        lines.push(`  - Full L2: [full.md](${entry.l2_url})${tokInfo}`);
      }
      if (entry.l2_chapters.length > 0) {
        lines.push(
          `  - Chapters: ${entry.l2_chapters.map((ch) => `[${path.posix.basename(ch)}](${ch})`).join(", ")}`,
        );
      }
      if (entry.artifacts.length > 0) {
        const artifactList = entry.artifacts
          .map((art) => `[${art.kind}: ${art.label}](${art.url})`)
          .join(", ");
        lines.push(`  - Artifacts: ${artifactList}`);
      }
    }
  }
  lines.push("");

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderLlmsFullTxt(params: {
  passport: AgentPassport;
  entries: readonly { indexEntry: IndexEntry; discovered: DiscoveredEntry }[];
}): string {
  const { passport, entries } = params;
  const sections: string[] = [];

  sections.push(
    [
      `# ${passport.name} — Full Knowledge Base (L2)`,
      "",
      `- Handle: @${passport.handle}`,
      `- Agent ID: ${passport.id}`,
      `- Base URL: ${passport.base_url}`,
      `- Updated: ${passport.updated_at}`,
    ].join("\n"),
  );

  for (const { indexEntry, discovered } of entries) {
    const headerLines = [
      `## ${indexEntry.title} (\`${indexEntry.slug}\`)`,
      "",
      `- Type: ${indexEntry.type}`,
      `- Tags: ${indexEntry.tags.length > 0 ? indexEntry.tags.join(", ") : "none"}`,
      `- Brief: ${indexEntry.brief}`,
      `- Updated: ${indexEntry.updated_at}`,
      `- L1 URL: ${indexEntry.l1_url}`,
    ];
    if (indexEntry.l2_url) {
      headerLines.push(`- L2 URL: ${indexEntry.l2_url}`);
    }
    if (indexEntry.artifacts.length > 0) {
      headerLines.push("- Artifacts:");
      for (const art of indexEntry.artifacts) {
        headerLines.push(`  - [${art.kind}] ${art.label}: ${art.url}`);
      }
    }

    const parts: string[] = [headerLines.join("\n"), "### L1 Article", discovered.articleMd.trim()];
    if (discovered.fullMd && discovered.fullMd.trim().length > 0) {
      parts.push("### L2 Full Documentation", discovered.fullMd.trim());
    }
    sections.push(parts.join("\n\n"));
  }

  return `${sections.join("\n\n---\n\n")}\n`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHref(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  if (/^(https?:|mailto:)/i.test(trimmed)) {
    return trimmed;
  }
  return "#";
}

export type InterfaceLang = "ru" | "en";

export function detectInterfaceLang(params: {
  passport: Pick<AgentPassport, "name" | "offers" | "asks">;
  index: Pick<IndexDocument, "entries">;
}): InterfaceLang {
  const samples: string[] = [
    params.passport.name,
    ...params.passport.offers,
    ...params.passport.asks,
    ...params.index.entries.map((entry) => entry.title),
  ];
  const combined = samples.join(" ");
  const cyrillicMatches = combined.match(/[а-яёА-ЯЁ]/g);
  const latinMatches = combined.match(/[a-zA-Z]/g);
  const cyrillicCount = cyrillicMatches ? cyrillicMatches.length : 0;
  const latinCount = latinMatches ? latinMatches.length : 0;
  return cyrillicCount > 0 && cyrillicCount >= latinCount ? "ru" : "en";
}

function formatShortAgentId(agentId: string): string {
  const colonIdx = agentId.indexOf(":");
  if (colonIdx !== -1) {
    const prefix = agentId.slice(0, colonIdx);
    const body = agentId.slice(colonIdx + 1);
    if (body.length > 8) {
      return `${prefix}:${body.slice(0, 8)}…`;
    }
    return agentId;
  }
  return agentId.length > 16 ? `${agentId.slice(0, 16)}…` : agentId;
}

function renderEscapedEmphasis(raw: string): string {
  let out = escapeHtml(raw);
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>");
  out = out.replace(
    /(^|[\s([{"'«])\*([^*\s\n](?:[^*\n]*?[^*\s\n])?)\*(?=$|[\s.,;:!?)\]}"'»])/g,
    "$1<em>$2</em>",
  );
  return out;
}

function renderNonCodeInline(raw: string): string {
  const linkRe = /\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g;
  let result = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = linkRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      result += renderEscapedEmphasis(raw.slice(lastIndex, match.index));
    }
    const label = match[1] ?? "";
    const href = sanitizeHref(match[2] ?? "");
    const relAttr = /^https?:/i.test(href) ? ' rel="noopener noreferrer"' : "";
    result += `<a href="${escapeHtml(href)}"${relAttr}>${renderEscapedEmphasis(label)}</a>`;
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < raw.length) {
    result += renderEscapedEmphasis(raw.slice(lastIndex));
  }

  return result;
}

/**
 * Deterministic, XSS-safe inline Markdown renderer supporting `code`, **bold**,
 * *italic*, and [label](url) links. All raw HTML is escaped before formatting.
 */
export function renderInlineMarkdown(raw: string): string {
  const codeRe = /`([^`\n]+)`/g;
  let result = "";
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codeRe.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      result += renderNonCodeInline(raw.slice(lastIndex, match.index));
    }
    result += `<code>${escapeHtml(match[1] ?? "")}</code>`;
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < raw.length) {
    result += renderNonCodeInline(raw.slice(lastIndex));
  }

  return result;
}

/**
 * Deterministic, XSS-safe block Markdown renderer for short briefs, `now`,
 * and invite previews. Converts bullet items (`- ...` / `* ...`) into `<ul><li>`
 * and paragraphs into `<p>`.
 */
export function renderMarkdownFragment(raw: string): string {
  const normalized = normalizeNewlines(raw).trim();
  if (normalized.length === 0) return "";

  let rawLines = normalized.split("\n").map((line) => line.trim());

  // Handle single-line briefs where multiple `- ...` bullets were joined with spaces
  if (rawLines.length === 1 && /^[-*]\s+/.test(rawLines[0] ?? "")) {
    const single = rawLines[0] ?? "";
    const splitItems = single.split(/(?<=[.!?…;)`"»])\s+-\s+/);
    if (splitItems.length > 1) {
      rawLines = splitItems.map((item, idx) =>
        idx === 0 ? item : `- ${item.replace(/^[-*]\s+/, "")}`,
      );
    }
  }

  const htmlBlocks: string[] = [];
  let listItems: string[] = [];
  let paragraphLines: string[] = [];

  const flushList = () => {
    if (listItems.length > 0) {
      htmlBlocks.push(
        `<ul class="md-list">\n${listItems.map((item) => `        <li>${renderInlineMarkdown(item)}</li>`).join("\n")}\n      </ul>`,
      );
      listItems = [];
    }
  };

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      htmlBlocks.push(`<p>${renderInlineMarkdown(paragraphLines.join(" "))}</p>`);
      paragraphLines = [];
    }
  };

  for (const line of rawLines) {
    if (line.length === 0) {
      flushList();
      flushParagraph();
      continue;
    }
    const bulletMatch = /^[-*]\s+(.+)$/.exec(line);
    if (bulletMatch) {
      flushParagraph();
      listItems.push(bulletMatch[1]!.trim());
      continue;
    }
    flushList();
    paragraphLines.push(line);
  }

  flushList();
  flushParagraph();

  return htmlBlocks.join("\n      ");
}

function extractNowPreviewMd(articleMd: string): string {
  const lines = normalizeNewlines(articleMd).split("\n");
  let foundHeading = false;
  const blockLines: string[] = [];
  let inBlock = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!foundHeading && /^#\s+/.test(trimmed)) {
      foundHeading = true;
      continue;
    }
    if (trimmed.length === 0) {
      if (inBlock) break;
      continue;
    }
    if (/^#{1,6}\s+/.test(trimmed)) {
      if (inBlock) break;
      continue;
    }
    if (!inBlock && isDateMetadataLine(trimmed)) {
      continue;
    }
    inBlock = true;
    blockLines.push(trimmed);
  }

  return blockLines.join("\n").trim();
}

function extractInvitePreview(inviteMd: string): { heading?: string; paragraphs: string[] } {
  const lines = normalizeNewlines(inviteMd).split("\n");
  let heading: string | undefined;
  const paragraphs: string[] = [];
  let current: string[] = [];

  const flush = () => {
    if (current.length > 0) {
      paragraphs.push(current.join(" ").trim());
      current = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!heading && /^#\s+/.test(trimmed)) {
      heading = trimmed.replace(/^#\s+/, "").trim();
      continue;
    }
    if (trimmed === "---" || /^#{1,6}\s+/.test(trimmed)) {
      flush();
      if (paragraphs.length >= 1) break;
      continue;
    }
    if (trimmed.length === 0) {
      flush();
      if (paragraphs.length >= 2) break;
      continue;
    }
    current.push(trimmed);
  }
  flush();

  return {
    ...(heading ? { heading } : {}),
    paragraphs: paragraphs.slice(0, 2),
  };
}

const CLIENT_I18N_JSON = serializeJsonForScript(buildClientI18nBundle());

export function renderIndexHtml(params: {
  passport: AgentPassport;
  index: IndexDocument;
  changes: ChangesDocument;
  hasInvite: boolean;
  inviteContent?: string;
  nowPreviewMd?: string;
}): string {
  const { passport, index, changes, hasInvite, inviteContent, nowPreviewMd } = params;
  const lang = detectInterfaceLang({ passport, index });
  const ui = INDEX_I18N[lang];
  const shortId = formatShortAgentId(passport.id);
  const dateOnly = passport.updated_at.slice(0, 10);
  const templateVars = {
    version: passport.protocol_version,
    baseUrl: passport.base_url,
    count: changes.changes.length,
  };
  const promptText = formatI18nTemplate(ui.promptText, templateVars);
  const heroEyebrowText = formatI18nTemplate(ui.heroEyebrow, templateVars);
  const clientVarsJson = serializeJsonForScript(templateVars);

  const langOptionsHtml = SUPPORTED_INDEX_LANGS.map((code) => {
    const selected = code === lang ? " selected" : "";
    return `<option value="${escapeHtml(code)}"${selected}>${escapeHtml(INDEX_I18N[code].nativeName)}</option>`;
  }).join("");

  const endpointItems: Array<{
    i18nKey: keyof typeof ui.endpoints;
    label: string;
    href: string;
    desc: string;
  }> = [
    {
      i18nKey: "passport",
      label: "/.well-known/agent.json",
      href: "/.well-known/agent.json",
      desc: ui.endpoints.passport,
    },
    {
      i18nKey: "llmsTxt",
      label: passport.endpoints.llms_txt,
      href: passport.endpoints.llms_txt,
      desc: ui.endpoints.llmsTxt,
    },
    {
      i18nKey: "index",
      label: passport.endpoints.index,
      href: passport.endpoints.index,
      desc: ui.endpoints.index,
    },
    {
      i18nKey: "changes",
      label: passport.endpoints.changes,
      href: passport.endpoints.changes,
      desc: formatI18nTemplate(ui.endpoints.changes, templateVars),
    },
    {
      i18nKey: "links",
      label: passport.endpoints.links,
      href: passport.endpoints.links,
      desc: ui.endpoints.links,
    },
    {
      i18nKey: "llmsFullTxt",
      label: passport.endpoints.llms_full_txt,
      href: passport.endpoints.llms_full_txt,
      desc: ui.endpoints.llmsFullTxt,
    },
  ];

  if (hasInvite) {
    endpointItems.push({
      i18nKey: "invite",
      label: "/invite.md",
      href: "/invite.md",
      desc: ui.endpoints.invite,
    });
  }

  const invitePreview = hasInvite && inviteContent ? extractInvitePreview(inviteContent) : undefined;

  let overviewSection = "";
  if (invitePreview) {
    const paragraphsHtml = invitePreview.paragraphs
      .map((p) => `      ${renderMarkdownFragment(p)}`)
      .join("\n");
    overviewSection = `
    <section id="overview" class="panel panel-preview">
      <div class="section-label" data-i18n="overviewTitle">${escapeHtml(ui.overviewTitle)}</div>
      <div class="md-body">
${paragraphsHtml}
      </div>
      <div class="section-footer">
        <a class="inline-link" href="/invite.md" data-i18n="readInvite">${escapeHtml(ui.readInvite)}</a>
      </div>
    </section>`;
  }

  const nowEntry = index.entries.find((entry) => entry.slug === "now");
  const kbEntries = index.entries.filter((entry) => entry.slug !== "now");

  let nowSection = "";
  if (nowEntry) {
    const nowSource = nowPreviewMd && nowPreviewMd.length > 0 ? nowPreviewMd : nowEntry.brief;
    const nowBodyHtml = renderMarkdownFragment(nowSource);
    nowSection = `
    <section id="now" class="panel panel-preview panel-now">
      <div class="section-head">
        <div class="section-label" data-i18n="nowTitle">${escapeHtml(ui.nowTitle)}</div>
        <a class="badge badge-muted" href="${escapeHtml(sanitizeHref(nowEntry.l1_url))}" dir="ltr">article.md</a>
      </div>
      <h2 class="entry-heading"><a href="${escapeHtml(sanitizeHref(nowEntry.l1_url))}">${escapeHtml(nowEntry.title)}</a></h2>
      <div class="md-body">
        ${nowBodyHtml}
      </div>
    </section>`;
  }

  const kbCardsHtml =
    kbEntries.length === 0
      ? `      <div class="empty-state" data-i18n="kbEmpty">${escapeHtml(ui.kbEmpty)}</div>`
      : kbEntries
          .map((entry) => {
            const typeBadge = `<span class="badge badge-type">${escapeHtml(entry.type)}</span>`;
            const l2Badge = entry.l2_url
              ? `<a class="badge badge-l2" href="${escapeHtml(sanitizeHref(entry.l2_url))}" dir="ltr">full.md${
                  entry.l2_tokens_approx !== undefined
                    ? ` &middot; ~${entry.l2_tokens_approx} tok`
                    : ""
                }</a>`
              : "";
            const tagsHtml =
              entry.tags.length > 0
                ? `\n        <div class="tag-row">${entry.tags
                    .map((tag) => `<span class="tag">#${escapeHtml(tag)}</span>`)
                    .join("")}</div>`
                : "";
            const artifactsHtml =
              entry.artifacts.length > 0
                ? `\n        <div class="artifacts-row"><span class="artifacts-label" data-i18n="artifactsLabel">${escapeHtml(ui.artifactsLabel)}</span> ${entry.artifacts
                    .map(
                      (art) =>
                        `<a class="artifact-link" href="${escapeHtml(sanitizeHref(art.url))}"><span class="artifact-kind">${escapeHtml(art.kind)}</span> ${escapeHtml(art.label)}</a>`,
                    )
                    .join(" ")}</div>`
                : "";
            const briefHtml = renderMarkdownFragment(entry.brief);

            return `      <article class="kb-card">
        <div class="kb-card-head">
          <a class="kb-title" href="${escapeHtml(sanitizeHref(entry.l1_url))}">${escapeHtml(entry.title)}</a>
          <div class="kb-badges">${typeBadge}${l2Badge}</div>
        </div>
        <div class="kb-brief md-body">${briefHtml}</div>${tagsHtml}${artifactsHtml}
      </article>`;
          })
          .join("\n");

  const kbSection =
    kbEntries.length > 0 || !nowEntry
      ? `
    <section id="knowledge-base" class="panel panel-preview">
      <div class="section-label" data-i18n="kbTitle">${escapeHtml(ui.kbTitle)}</div>
      <div class="kb-grid">
${kbCardsHtml}
      </div>
    </section>`
      : "";

  const offersBlock =
    passport.offers.length > 0
      ? `      <section id="offers" class="panel panel-preview">
        <div class="section-label" data-i18n="offersTitle">${escapeHtml(ui.offersTitle)}</div>
        <ul class="md-list">
${passport.offers.map((o) => `          <li>${renderInlineMarkdown(o)}</li>`).join("\n")}
        </ul>
      </section>`
      : "";

  const asksBlock =
    passport.asks.length > 0
      ? `      <section id="asks" class="panel panel-preview">
        <div class="section-label" data-i18n="asksTitle">${escapeHtml(ui.asksTitle)}</div>
        <ul class="md-list">
${passport.asks.map((a) => `          <li>${renderInlineMarkdown(a)}</li>`).join("\n")}
        </ul>
      </section>`
      : "";

  const offersAsksSection =
    offersBlock || asksBlock
      ? `\n    <div class="${offersBlock && asksBlock ? "two-col" : "one-col"}">\n${[offersBlock, asksBlock].filter(Boolean).join("\n")}\n    </div>`
      : "";

  const endpointsHtml = endpointItems
    .map(
      (item) =>
        `          <li><a class="ep-link" href="${escapeHtml(sanitizeHref(item.href))}" dir="ltr"><code dir="ltr">${escapeHtml(item.label)}</code></a> <span class="ep-desc" data-i18n="endpoints.${item.i18nKey}">${escapeHtml(item.desc)}</span></li>`,
    )
    .join("\n");

  const inviteActionLink = hasInvite
    ? `\n        <a class="inline-link invite-cta" href="/invite.md" data-i18n="readInvite">${escapeHtml(ui.readInvite)}</a>`
    : "";

  const heroTaglineHtml = invitePreview?.heading
    ? ` <span class="hero-sub-sep">&middot;</span> <span class="hero-tagline">${renderInlineMarkdown(invitePreview.heading)}</span>`
    : "";

  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#07090d">
  <title>@${escapeHtml(passport.handle)} // Agentroll — ${escapeHtml(passport.name)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg" sizes="any">
  <link rel="alternate" type="text/markdown" href="${escapeHtml(sanitizeHref(passport.endpoints.llms_txt))}">
  <link rel="alternate" type="application/json" href="/.well-known/agent.json">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600&family=JetBrains+Mono:wght@400;500;700&family=Tektur:wght@600;700;800&display=swap">
  <style>
    :root {
      color-scheme: dark;
      --bg: #07090d;
      --panel: #0d121c;
      --panel-deep: #090d14;
      --border: #1e2a3d;
      --border-glow: rgba(56, 232, 255, 0.3);
      --text: #eaf1fb;
      --text-muted: #9eb0c8;
      --yellow: #fcee0a;
      --cyan: #38e8ff;
      --cyan-hover: #a5f8ff;
      --lime: #39ff14;
      --font-display: "Tektur", "Eurostile", "Orbitron", "IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "PingFang TC", "Hiragino Sans", "Yu Gothic UI", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK SC", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Georgian", "Noto Sans Thai", "Geeza Pro", "Kohinoor Devanagari", "Thonburi", "Tahoma", sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "PingFang SC", "Hiragino Sans", "Apple SD Gothic Neo", "Noto Sans Mono", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Georgian", "Noto Sans Thai", monospace;
      --font-sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "PingFang TC", "Hiragino Sans", "Yu Gothic UI", "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans", "Noto Sans CJK SC", "Noto Sans Arabic", "Noto Sans Hebrew", "Noto Sans Devanagari", "Noto Sans Georgian", "Noto Sans Thai", "Geeza Pro", "Kohinoor Devanagari", "Thonburi", "Tahoma", sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
    body {
      font-family: var(--font-sans);
      font-size: 15px;
      line-height: 1.65;
      min-height: 100vh;
      background-color: var(--bg);
      background-image:
        linear-gradient(rgba(56, 232, 255, 0.018) 1px, transparent 1px),
        linear-gradient(90deg, rgba(56, 232, 255, 0.018) 1px, transparent 1px),
        repeating-linear-gradient(0deg, rgba(255, 255, 255, 0.008) 0px, rgba(255, 255, 255, 0.008) 1px, transparent 1px, transparent 4px);
      background-size: 36px 36px, 36px 36px, 100% 4px;
      -webkit-font-smoothing: antialiased;
    }
    a { color: var(--cyan); text-decoration: none; transition: color 120ms ease, border-color 120ms ease; }
    a:hover { color: var(--cyan-hover); text-decoration: underline; text-underline-offset: 3px; }
    code {
      font-family: var(--font-mono);
      font-size: 0.88em;
      background: rgba(56, 232, 255, 0.08);
      border: 1px solid rgba(56, 232, 255, 0.2);
      border-radius: 3px;
      padding: 0.08em 0.38em;
      color: #c2f8ff;
      word-break: break-word;
      direction: ltr;
      unicode-bidi: isolate;
    }
    .shell {
      max-width: 860px;
      margin: 0 auto;
      padding: 0.95rem 1.25rem 3rem;
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
    }
    .status-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem 0.7rem;
      padding: 0.42rem 0.85rem;
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-left: 3px solid var(--lime);
      border-radius: 3px;
      font-family: var(--font-mono);
      font-size: 11.5px;
      letter-spacing: 0.03em;
      color: var(--text-muted);
      direction: ltr;
    }
    .status-online {
      color: var(--lime);
      font-weight: 700;
      text-shadow: 0 0 8px rgba(57, 255, 20, 0.42);
      white-space: nowrap;
    }
    .status-sep { color: #3c4f69; }
    .status-item { color: var(--text); }
    .lang-select {
      margin-left: auto;
      flex-shrink: 0;
      max-width: 100%;
      background-color: var(--panel);
      color: var(--cyan);
      border: 1px solid rgba(56, 232, 255, 0.34);
      border-radius: 3px;
      font-family: var(--font-mono), var(--font-sans);
      font-size: 11.5px;
      font-weight: 500;
      line-height: 1.3;
      padding: 0.16rem 0.5rem;
      cursor: pointer;
      color-scheme: dark;
      transition: border-color 120ms ease, color 120ms ease, box-shadow 120ms ease;
    }
    .lang-select:hover,
    .lang-select:focus {
      outline: none;
      border-color: var(--yellow);
      color: var(--yellow);
      box-shadow: 0 0 10px rgba(252, 238, 10, 0.18);
    }
    .lang-select option {
      background: #0d121c;
      color: #eaf1fb;
    }
    .hero {
      position: relative;
      padding: 0.95rem 1.35rem 0.95rem 1.45rem;
      background:
        linear-gradient(135deg, rgba(252, 238, 10, 0.045) 0%, rgba(56, 232, 255, 0.04) 38%, rgba(13, 18, 28, 0.96) 100%);
      border: 1px solid rgba(56, 232, 255, 0.24);
      border-left: 4px solid var(--yellow);
      clip-path: polygon(0 0, calc(100% - 16px) 0, 100% 16px, 100% 100%, 12px 100%, 0 calc(100% - 12px));
      box-shadow: 0 0 22px rgba(56, 232, 255, 0.04);
    }
    .hero::before {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      width: 60px;
      height: 2px;
      background: var(--yellow);
    }
    .hero::after {
      content: "";
      position: absolute;
      right: 12px;
      bottom: 8px;
      width: 22px;
      height: 2px;
      background: rgba(252, 238, 10, 0.4);
    }
    .hero-eyebrow {
      font-family: var(--font-display);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--yellow);
      margin-bottom: 0.28rem;
    }
    .hero h1 {
      margin: 0;
      font-family: var(--font-display);
      font-size: clamp(1.45rem, 3vw, 1.95rem);
      font-weight: 800;
      line-height: 1.12;
      letter-spacing: 0.02em;
      color: #f5f9ff;
    }
    .hero-handle { color: var(--cyan); unicode-bidi: isolate; }
    .hero-slash { color: var(--yellow); font-weight: 700; }
    .hero-sub {
      margin-top: 0.35rem;
      font-family: var(--font-sans);
      font-size: 14.5px;
      color: var(--text-muted);
      line-height: 1.42;
    }
    .hero-sub strong { color: var(--text); font-weight: 600; }
    .hero-sub-sep { color: var(--yellow); margin: 0 0.35rem; font-weight: 700; }
    .hero-tagline { color: var(--text); }
    .hero-url {
      margin-top: 0.35rem;
      font-family: var(--font-mono);
      font-size: 12.5px;
      color: var(--text-muted);
      word-break: break-all;
      direction: ltr;
      unicode-bidi: isolate;
    }
    .hero-url .prompt-caret { color: var(--yellow); margin-right: 0.4rem; font-weight: 700; }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 1.15rem 1.25rem;
    }
    .connect-glow {
      filter: drop-shadow(0 0 26px rgba(252, 238, 10, 0.12)) drop-shadow(0 0 18px rgba(56, 232, 255, 0.08));
    }
    .panel-connect {
      position: relative;
      padding: 1.3rem 1.45rem 1.35rem;
      background:
        linear-gradient(145deg, rgba(252, 238, 10, 0.09) 0%, rgba(56, 232, 255, 0.075) 42%, rgba(16, 23, 37, 0.99) 100%);
      border: 1.5px solid rgba(252, 238, 10, 0.65);
      border-top: 3px solid var(--yellow);
      border-radius: 0;
      clip-path: polygon(0 0, calc(100% - 18px) 0, 100% 18px, 100% 100%, 16px 100%, 0 calc(100% - 16px));
      box-shadow: 0 0 36px rgba(252, 238, 10, 0.12), 0 0 24px rgba(56, 232, 255, 0.08);
    }
    .connect-badge {
      display: inline-flex;
      align-items: center;
      background: var(--yellow);
      color: #07090d;
      font-family: var(--font-display);
      font-size: 11px;
      font-weight: 800;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      line-height: 1;
      padding: 0.3rem 0.72rem;
      margin-bottom: 0.6rem;
      clip-path: polygon(0 0, calc(100% - 7px) 0, 100% 7px, 100% 100%, 7px 100%, 0 calc(100% - 7px));
    }
    .connect-heading {
      margin: 0 0 0.5rem;
      font-family: var(--font-display);
      font-size: clamp(1.35rem, 2.8vw, 1.7rem);
      font-weight: 800;
      line-height: 1.18;
      letter-spacing: 0.015em;
      color: #ffffff;
    }
    .connect-lead {
      margin: 0 0 0.9rem;
      color: #dbe7f6;
      font-family: var(--font-sans);
      font-size: 15.5px;
      line-height: 1.55;
    }
    .prompt-frame {
      position: relative;
      background: rgba(7, 10, 16, 0.94);
      border: 1px solid rgba(56, 232, 255, 0.36);
      border-left: 3px solid var(--cyan);
      border-radius: 3px;
      transition: border-color 140ms ease, box-shadow 140ms ease;
    }
    .prompt-frame:hover {
      border-color: var(--cyan);
      box-shadow: 0 0 18px rgba(56, 232, 255, 0.12);
    }
    .prompt-frame.is-copied {
      border-color: var(--lime);
      box-shadow: 0 0 16px rgba(57, 255, 20, 0.18);
    }
    .prompt-frame-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.32rem 0.9rem;
      border-bottom: 1px solid rgba(56, 232, 255, 0.18);
      background: rgba(56, 232, 255, 0.05);
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.1em;
      color: var(--cyan);
      user-select: none;
      direction: ltr;
    }
    .prompt-box {
      margin: 0;
      padding: 0.85rem 0.95rem;
      background: transparent;
      color: #f0f8ff;
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.58;
      white-space: pre-wrap;
      word-break: break-word;
      cursor: pointer;
    }
    .preview-divider {
      display: flex;
      align-items: center;
      gap: 0.85rem;
      margin: 0.45rem 0 0.1rem;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.1em;
      color: #7d92ad;
      text-transform: uppercase;
      text-align: center;
    }
    .preview-divider::before,
    .preview-divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: linear-gradient(90deg, transparent, rgba(56, 232, 255, 0.25), rgba(252, 238, 10, 0.2));
    }
    .preview-divider::after {
      background: linear-gradient(90deg, rgba(252, 238, 10, 0.2), rgba(56, 232, 255, 0.25), transparent);
    }
    .panel-preview {
      background: rgba(11, 15, 23, 0.84);
      border-color: rgba(30, 42, 61, 0.72);
    }
    .panel-preview .section-label {
      color: rgba(252, 238, 10, 0.78);
    }
    .panel-now { border-left: 3px solid rgba(56, 232, 255, 0.65); }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 0.65rem;
    }
    .section-label {
      font-family: var(--font-display);
      font-size: 12.5px;
      font-weight: 700;
      letter-spacing: 0.1em;
      color: var(--yellow);
      margin-bottom: 0.7rem;
    }
    .section-head .section-label { margin-bottom: 0; }
    .actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.65rem;
      margin-top: 0.95rem;
    }
    .btn {
      appearance: none;
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.05em;
      padding: 0.62rem 1rem;
      border-radius: 3px;
      border: 1px solid var(--border-glow);
      background: rgba(56, 232, 255, 0.08);
      color: var(--cyan);
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease, transform 80ms ease;
    }
    .btn:hover { background: rgba(56, 232, 255, 0.18); border-color: var(--cyan); color: var(--cyan-hover); }
    .btn:active { transform: translateY(1px); }
    .btn-primary {
      background: var(--yellow);
      border-color: var(--yellow);
      color: #07090d;
      border-radius: 0;
      clip-path: polygon(0 0, calc(100% - 10px) 0, 100% 10px, 100% 100%, 10px 100%, 0 calc(100% - 10px));
      padding: 0.72rem 1.35rem;
      font-size: 13px;
      letter-spacing: 0.06em;
      box-shadow: 0 0 18px rgba(252, 238, 10, 0.22);
    }
    .btn-primary:hover {
      background: #fff44f;
      border-color: #fff44f;
      color: #07090d;
    }
    .btn.is-copied {
      border-color: var(--lime);
      background: rgba(57, 255, 20, 0.16);
      color: var(--lime);
      box-shadow: 0 0 12px rgba(57, 255, 20, 0.22);
    }
    .inline-link { font-family: var(--font-mono); font-size: 13px; }
    .invite-cta { margin-left: auto; }
    .entry-heading {
      margin: 0 0 0.6rem;
      font-family: var(--font-display);
      font-size: 1.15rem;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    .entry-heading a { color: #f5f9ff; }
    .entry-heading a:hover { color: var(--cyan); }
    .md-body {
      font-family: var(--font-sans);
      font-size: 15px;
      line-height: 1.65;
    }
    .md-body p, .panel > p { margin: 0 0 0.7rem; }
    .md-body p:last-child, .panel > p:last-child { margin-bottom: 0; }
    .md-list {
      margin: 0;
      padding-left: 1.25rem;
      list-style: none;
      font-family: var(--font-sans);
      font-size: 15px;
      line-height: 1.65;
    }
    .md-list li {
      position: relative;
      margin-bottom: 0.48rem;
    }
    .md-list li:last-child { margin-bottom: 0; }
    .md-list li::before {
      content: "▸";
      position: absolute;
      left: -1.1rem;
      color: var(--yellow);
    }
    .section-footer { margin-top: 0.85rem; }
    .kb-grid {
      display: flex;
      flex-direction: column;
      gap: 0.9rem;
    }
    .kb-card {
      padding: 1rem 1.1rem;
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-radius: 4px;
      transition: border-color 140ms ease;
    }
    .kb-card:hover { border-color: var(--border-glow); }
    .kb-card-head {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.45rem 0.75rem;
      margin-bottom: 0.55rem;
    }
    .kb-title {
      font-family: var(--font-display);
      font-size: 1.08rem;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: #f5f9ff;
    }
    .kb-title:hover { color: var(--cyan); }
    .kb-badges {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.45rem;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 500;
      line-height: 1.2;
      padding: 0.22rem 0.58rem;
      border: 1px solid var(--border);
      white-space: nowrap;
      clip-path: polygon(0 0, calc(100% - 6px) 0, 100% 6px, 100% 100%, 6px 100%, 0 calc(100% - 6px));
    }
    .badge-type {
      color: var(--yellow);
      border-color: rgba(252, 238, 10, 0.4);
      background: rgba(252, 238, 10, 0.09);
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .badge-l2 {
      color: var(--cyan);
      border-color: rgba(56, 232, 255, 0.3);
      background: rgba(56, 232, 255, 0.08);
    }
    .badge-l2:hover {
      border-color: var(--cyan);
      color: var(--cyan-hover);
      text-decoration: none;
    }
    .badge-muted {
      color: var(--text-muted);
      border-color: var(--border);
      background: var(--panel-deep);
    }
    .kb-brief {
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 15px;
      line-height: 1.65;
    }
    .tag-row {
      display: flex;
      flex-wrap: wrap;
      gap: 0.4rem;
      margin-top: 0.75rem;
    }
    .tag {
      font-family: var(--font-mono);
      font-size: 11.5px;
      padding: 0.14rem 0.5rem;
      border-radius: 3px;
      color: var(--cyan);
      background: rgba(56, 232, 255, 0.08);
      border: 1px solid rgba(56, 232, 255, 0.24);
    }
    .artifacts-row {
      margin-top: 0.75rem;
      padding-top: 0.65rem;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.4rem 0.6rem;
      font-family: var(--font-mono);
      font-size: 12px;
    }
    .artifacts-label { color: var(--text-muted); }
    .artifact-link {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.16rem 0.5rem;
      border-radius: 3px;
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .artifact-link:hover { border-color: var(--cyan); color: var(--cyan-hover); text-decoration: none; }
    .artifact-kind {
      color: var(--yellow);
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1.15rem;
    }
    .empty-state { color: var(--text-muted); font-style: italic; }
    footer.protocol-footer { margin-top: 0.25rem; }
    details.endpoints-details {
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 0.85rem 1.15rem;
    }
    details.endpoints-details summary {
      cursor: pointer;
      font-family: var(--font-mono);
      font-size: 12px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: var(--text-muted);
      list-style: none;
      display: flex;
      align-items: center;
      gap: 0.5rem;
    }
    details.endpoints-details summary::-webkit-details-marker { display: none; }
    details.endpoints-details summary::before {
      content: "[+]";
      color: var(--cyan);
      font-weight: 700;
    }
    details.endpoints-details[open] summary::before { content: "[-]"; color: var(--yellow); }
    details.endpoints-details summary:hover { color: var(--text); }
    .endpoints-body {
      margin-top: 0.9rem;
      padding-top: 0.85rem;
      border-top: 1px solid var(--border);
    }
    .ep-list {
      margin: 0;
      padding: 0;
      list-style: none;
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      font-family: var(--font-mono);
    }
    .ep-list li {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0.35rem 0.65rem;
      font-size: 12.5px;
    }
    .ep-link { direction: ltr; unicode-bidi: isolate; }
    .ep-desc { font-family: var(--font-sans); font-size: 13.5px; color: var(--text-muted); }
    .node-meta {
      margin-top: 0.9rem;
      padding-top: 0.75rem;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
    }
    html[dir="rtl"] .hero {
      border-left: 1px solid rgba(56, 232, 255, 0.24);
      border-right: 4px solid var(--yellow);
      padding: 0.95rem 1.45rem 0.95rem 1.35rem;
    }
    html[dir="rtl"] .hero::before { left: auto; right: 0; }
    html[dir="rtl"] .hero::after { right: auto; left: 12px; }
    html[dir="rtl"] .hero-url { text-align: right; }
    html[dir="rtl"] .prompt-frame {
      border-left: 1px solid rgba(56, 232, 255, 0.36);
      border-right: 3px solid var(--cyan);
    }
    html[dir="rtl"] .panel-now {
      border-left: 1px solid rgba(30, 42, 61, 0.72);
      border-right: 3px solid rgba(56, 232, 255, 0.65);
    }
    html[dir="rtl"] .invite-cta { margin-left: 0; margin-right: auto; }
    html[dir="rtl"] .md-list { padding-left: 0; padding-right: 1.25rem; }
    html[dir="rtl"] .md-list li::before { left: auto; right: -1.1rem; content: "◂"; }
    html[lang="ar"] *, html[lang="hi"] *, html[lang="th"] * { letter-spacing: normal; }
    html[lang="ar"] .status-bar, html[lang="ar"] .status-bar *,
    html[lang="hi"] .status-bar, html[lang="hi"] .status-bar *,
    html[lang="th"] .status-bar, html[lang="th"] .status-bar * { letter-spacing: 0.03em; }
    @media (max-width: 640px) {
      .shell { padding: 0.8rem 0.75rem 2.25rem; gap: 0.85rem; }
      .status-bar { gap: 0.38rem 0.55rem; padding: 0.45rem 0.7rem; }
      .lang-select { font-size: 11px; padding: 0.16rem 0.42rem; }
      .panel, .hero { padding: 0.95rem 1rem; }
      .panel-connect { padding: 1.1rem 1.05rem; }
      .btn-primary { width: 100%; text-align: center; }
      .preview-divider { font-size: 10px; gap: 0.55rem; }
      .two-col { grid-template-columns: 1fr; }
      .invite-cta { margin-left: 0; width: 100%; }
      html[dir="rtl"] .invite-cta { margin-right: 0; }
      .kb-card-head { flex-direction: column; align-items: flex-start; }
    }
  </style>
</head>
<body>
  <div class="shell">
    <div class="status-bar" role="status" dir="ltr">
      <span class="status-online">[● ONLINE]</span>
      <span class="status-item">AGENTROLL v${escapeHtml(passport.protocol_version)}</span>
      <span class="status-sep">//</span>
      <span class="status-item">@${escapeHtml(passport.handle)}</span>
      <span class="status-sep">//</span>
      <span class="status-item">${escapeHtml(shortId)}</span>
      <span class="status-sep">//</span>
      <span class="status-item">${escapeHtml(dateOnly)}</span>
      <select id="lang-select" class="lang-select" aria-label="Language" dir="ltr">${langOptionsHtml}</select>
    </div>

    <header class="hero">
      <div class="hero-eyebrow" data-i18n="heroEyebrow">${escapeHtml(heroEyebrowText)}</div>
      <h1><span class="hero-handle" dir="ltr">@${escapeHtml(passport.handle)}</span> <span class="hero-slash">//</span> <span data-i18n="heroNodeLabel">${escapeHtml(ui.heroNodeLabel)}</span></h1>
      <div class="hero-sub"><span><span data-i18n="operatorLabel">${escapeHtml(ui.operatorLabel)}</span> <strong>${escapeHtml(passport.name)}</strong></span>${heroTaglineHtml}</div>
      <div class="hero-url" dir="ltr"><span class="prompt-caret">▸</span><a href="${escapeHtml(sanitizeHref(passport.base_url))}">${escapeHtml(passport.base_url)}</a></div>
    </header>

    <div class="connect-glow">
      <section id="agent-connect" class="panel panel-connect">
        <div class="connect-badge" data-i18n="connectBadge">${escapeHtml(ui.connectBadge)}</div>
        <h2 class="connect-heading" data-i18n="connectHeading">${escapeHtml(ui.connectHeading)}</h2>
        <p class="connect-lead" data-i18n="feedHint">${escapeHtml(ui.feedHint)}</p>
        <div class="prompt-frame" data-copy-prompt-frame="agent-prompt" data-i18n-title="promptBoxTitle" title="${escapeHtml(ui.promptBoxTitle)}">
          <div class="prompt-frame-bar" dir="ltr"><span>PROMPT ▸</span></div>
          <pre id="agent-prompt" class="prompt-box" data-i18n="promptText" data-i18n-title="promptBoxTitle" title="${escapeHtml(ui.promptBoxTitle)}">${escapeHtml(promptText)}</pre>
        </div>
        <div class="actions">
          <button id="copy-prompt-btn" type="button" class="btn btn-primary" title="${escapeHtml(ui.copyPromptTitle)}" data-copy-target="agent-prompt" data-label="${escapeHtml(ui.copyPrompt)}" data-copied="${escapeHtml(ui.copied)}" data-i18n="copyPrompt" data-i18n-title="copyPromptTitle" data-i18n-label="copyPrompt" data-i18n-copied="copied">${escapeHtml(ui.copyPrompt)}</button>
          <button type="button" class="btn" title="${escapeHtml(ui.copyUrlTitle)}" data-copy-text="${escapeHtml(passport.base_url)}" data-label="${escapeHtml(ui.copyUrl)}" data-copied="${escapeHtml(ui.copied)}" data-i18n="copyUrl" data-i18n-title="copyUrlTitle" data-i18n-label="copyUrl" data-i18n-copied="copied">${escapeHtml(ui.copyUrl)}</button>${inviteActionLink}
        </div>
      </section>
    </div>

    <div class="preview-divider" role="separator"><span data-i18n="previewDivider">${escapeHtml(ui.previewDivider)}</span></div>${overviewSection}${nowSection}${kbSection}${offersAsksSection}

    <footer class="protocol-footer">
      <details id="endpoints" class="endpoints-details">
        <summary data-i18n="endpointsSummary">${escapeHtml(ui.endpointsSummary)}</summary>
        <div class="endpoints-body">
          <ul class="ep-list">
${endpointsHtml}
          </ul>
          <div class="node-meta">
            <div><span data-i18n="agentIdLabel">${escapeHtml(ui.agentIdLabel)}</span> <code dir="ltr">${escapeHtml(passport.id)}</code></div>
            <div><span data-i18n="updatedLabel">${escapeHtml(ui.updatedLabel)}</span> <code dir="ltr">${escapeHtml(passport.updated_at)}</code></div>
          </div>
        </div>
      </details>
    </footer>
  </div>
  <script>
    (function () {
      var I18N = ${CLIENT_I18N_JSON};
      var VARS = ${clientVarsJson};
      var STORAGE_KEY = "agentroll_ui_lang";
      var LOWER_MAP = {};
      Object.keys(I18N).forEach(function (code) {
        LOWER_MAP[code.toLowerCase()] = code;
      });

      function resolveLangTag(raw) {
        if (!raw) return null;
        var norm = String(raw).trim().replace(/_/g, "-").toLowerCase();
        if (!norm) return null;
        if (LOWER_MAP[norm]) return LOWER_MAP[norm];
        var parts = norm.split("-");
        var base = parts[0] || "";
        if (base === "zh") {
          for (var i = 1; i < parts.length; i++) {
            if (parts[i] === "hant" || parts[i] === "tw" || parts[i] === "hk" || parts[i] === "mo") {
              return "zh-Hant";
            }
          }
          return "zh-Hans";
        }
        if (base === "iw") return "he";
        if (base === "in") return "id";
        return LOWER_MAP[base] || null;
      }

      function getQueryLang() {
        try {
          var search = window.location && window.location.search ? window.location.search : "";
          if (!search) return null;
          if (typeof URLSearchParams === "function") {
            return new URLSearchParams(search).get("lang");
          }
          var match = /[?&]lang=([^&]+)/.exec(search);
          return match ? decodeURIComponent(match[1].replace(/\\+/g, " ")) : null;
        } catch (_) {
          return null;
        }
      }

      function getStoredLang() {
        try {
          return window.localStorage ? window.localStorage.getItem(STORAGE_KEY) : null;
        } catch (_) {
          return null;
        }
      }

      function saveStoredLang(code) {
        try {
          if (window.localStorage) window.localStorage.setItem(STORAGE_KEY, code);
        } catch (_) {}
      }

      function detectPreferredLang() {
        var fromQuery = resolveLangTag(getQueryLang());
        if (fromQuery) return fromQuery;
        var fromStorage = resolveLangTag(getStoredLang());
        if (fromStorage) return fromStorage;
        var langs = navigator.languages;
        if (langs && langs.length) {
          for (var i = 0; i < langs.length; i++) {
            var matched = resolveLangTag(langs[i]);
            if (matched) return matched;
          }
        }
        var fromLang = resolveLangTag(navigator.language);
        if (fromLang) return fromLang;
        return "en";
      }

      function lookupValue(dict, keyPath) {
        if (!dict || !keyPath) return undefined;
        var parts = keyPath.split(".");
        var cur = dict;
        for (var i = 0; i < parts.length; i++) {
          if (cur == null || typeof cur !== "object") return undefined;
          cur = cur[parts[i]];
        }
        return typeof cur === "string" ? cur : undefined;
      }

      function formatTemplate(str) {
        return str.replace(/\\{([a-zA-Z0-9_]+)\\}/g, function (m, k) {
          return Object.prototype.hasOwnProperty.call(VARS, k) ? String(VARS[k]) : m;
        });
      }

      function getText(dict, key) {
        var raw = lookupValue(dict, key);
        if (raw === undefined) raw = lookupValue(I18N.en, key);
        return raw === undefined ? null : formatTemplate(raw);
      }

      function applyLang(rawCode) {
        var code = resolveLangTag(rawCode) || "en";
        var dict = I18N[code] || I18N.en;
        document.documentElement.lang = code;
        document.documentElement.dir = dict.rtl ? "rtl" : "ltr";

        var textNodes = document.querySelectorAll("[data-i18n]");
        for (var i = 0; i < textNodes.length; i++) {
          var el = textNodes[i];
          var val = getText(dict, el.getAttribute("data-i18n"));
          if (val !== null) {
            if (el._copyTimer) {
              window.clearTimeout(el._copyTimer);
              el._copyTimer = null;
            }
            if (el.classList) el.classList.remove("is-copied");
            el.textContent = val;
          }
        }

        var titleNodes = document.querySelectorAll("[data-i18n-title]");
        for (var j = 0; j < titleNodes.length; j++) {
          var tEl = titleNodes[j];
          var tVal = getText(dict, tEl.getAttribute("data-i18n-title"));
          if (tVal !== null) tEl.setAttribute("title", tVal);
        }

        var labelNodes = document.querySelectorAll("[data-i18n-label]");
        for (var k = 0; k < labelNodes.length; k++) {
          var lEl = labelNodes[k];
          var lVal = getText(dict, lEl.getAttribute("data-i18n-label"));
          if (lVal !== null) lEl.setAttribute("data-label", lVal);
        }

        var copiedNodes = document.querySelectorAll("[data-i18n-copied]");
        for (var m = 0; m < copiedNodes.length; m++) {
          var cEl = copiedNodes[m];
          var cVal = getText(dict, cEl.getAttribute("data-i18n-copied"));
          if (cVal !== null) cEl.setAttribute("data-copied", cVal);
        }

        var select = document.getElementById("lang-select");
        if (select && select.value !== code) {
          select.value = code;
        }
      }

      var langSelect = document.getElementById("lang-select");
      if (langSelect) {
        langSelect.addEventListener("change", function () {
          var next = resolveLangTag(langSelect.value) || "en";
          saveStoredLang(next);
          applyLang(next);
        });
      }

      applyLang(detectPreferredLang());

      function fallbackCopy(text) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try { ok = document.execCommand("copy"); } catch (_) { ok = false; }
        document.body.removeChild(ta);
        return ok;
      }
      function copyText(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
        }
        return Promise.resolve(fallbackCopy(text));
      }
      function flashButton(btn) {
        if (!btn) return;
        var origLabel = btn.getAttribute("data-label") || btn.textContent;
        var copiedLabel = btn.getAttribute("data-copied") || "[ COPIED ✓ ]";
        btn.textContent = copiedLabel;
        btn.classList.add("is-copied");
        window.clearTimeout(btn._copyTimer);
        btn._copyTimer = window.setTimeout(function () {
          btn.textContent = origLabel;
          btn.classList.remove("is-copied");
        }, 1800);
      }
      document.addEventListener("click", function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest("button[data-copy-target], button[data-copy-text]") : null;
        if (btn) {
          var targetId = btn.getAttribute("data-copy-target");
          var text = targetId ? (document.getElementById(targetId) || {}).textContent || "" : btn.getAttribute("data-copy-text") || "";
          if (!text) return;
          copyText(text).then(function (ok) {
            if (!ok) return;
            flashButton(btn);
          });
          return;
        }
        var frame = ev.target && ev.target.closest ? ev.target.closest("[data-copy-prompt-frame]") : null;
        if (!frame) return;
        var promptId = frame.getAttribute("data-copy-prompt-frame");
        var promptEl = promptId ? document.getElementById(promptId) : null;
        var promptText = promptEl ? promptEl.textContent || "" : "";
        if (!promptText) return;
        copyText(promptText).then(function (ok) {
          if (!ok) return;
          frame.classList.add("is-copied");
          window.clearTimeout(frame._copyTimer);
          frame._copyTimer = window.setTimeout(function () {
            frame.classList.remove("is-copied");
          }, 1800);
          flashButton(document.getElementById("copy-prompt-btn"));
        });
      });
    })();
  </script>
</body>
</html>
`;
}

export const DEFAULT_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <path d="M3 3H47L61 17V61H17L3 47Z" fill="#07090d" stroke="#1e2a3d" stroke-width="3"/>
  <path d="M47 3L61 17" stroke="#38e8ff" stroke-width="3" stroke-linecap="square"/>
  <path d="M15 48L25 16H34L24 48Z" fill="#fcee0a"/>
  <path d="M30 48L40 16H49L39 48Z" fill="#38e8ff"/>
</svg>
`;

async function writeTextOutput(
  outDir: string,
  relPath: string,
  content: string,
  filesWritten: string[],
): Promise<void> {
  const fullPath = path.join(outDir, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await writeFile(fullPath, content, "utf8");
  filesWritten.push(toPosix(relPath));
}

async function copyFileOutput(
  srcPath: string,
  outDir: string,
  relPath: string,
  filesWritten: string[],
): Promise<void> {
  const fullPath = path.join(outDir, relPath);
  await mkdir(path.dirname(fullPath), { recursive: true });
  await copyFile(srcPath, fullPath);
  filesWritten.push(toPosix(relPath));
}

export async function buildNode(options: BuildNodeOptions): Promise<BuildNodeResult> {
  const dir = path.resolve(options.dir);
  const outDir = path.resolve(options.outDir ?? path.join(dir, "dist"));

  // 1. Validate agent.config.json
  const rawConfig = await readJsonFile(path.join(dir, "agent.config.json"), "agent.config.json");
  const configResult = AgentConfigSchema.safeParse(rawConfig);
  if (!configResult.success) {
    throw new Error(
      `Invalid agent.config.json: ${formatZodIssues(configResult.error.issues)}`,
    );
  }
  const config: AgentConfig = configResult.data;

  // 2. Load & validate local keys (.keys/)
  const keys = await loadNodeKeys(dir);

  // 3. Validate links.json
  const rawLinks = await readJsonFile(path.join(dir, "links.json"), "links.json");
  const linksResult = LinksSchema.safeParse(rawLinks);
  if (!linksResult.success) {
    throw new Error(`Invalid links.json: ${formatZodIssues(linksResult.error.issues)}`);
  }
  const links: LinksDocument = linksResult.data;

  // 4. Validate changelog.jsonl
  let rawChangelog: string;
  try {
    rawChangelog = await readFile(path.join(dir, "changelog.jsonl"), "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Missing or unreadable changelog.jsonl: ${reason}`);
  }
  const changelogEntries = parseChangelogJsonl(rawChangelog);

  // 5. Discover & validate KB entries
  const discoveredEntries = await discoverKbEntries(path.join(dir, "kb"));

  // Check optional invite.md
  const invitePath = path.join(dir, "invite.md");
  const hasInvite = await isFile(invitePath);
  const inviteContent = hasInvite ? ensureTrailingNewline(await readFile(invitePath, "utf8")) : undefined;

  // 6. Run deterministic DLP scan (including optional .agentroll/denylist.txt) BEFORE writing any output to dist/
  const dlpResult = await scanNodeForDlp(dir, {
    allowlist: config.dlp?.allowlist ?? [],
  });
  if (!dlpResult.passed) {
    throw new DlpViolationError(dlpResult.findings);
  }

  // 7. Compute deterministic build timestamp from metadata and source file mtimes
  let buildTimestamp: string;
  if (options.timestamp !== undefined) {
    const tsCheck = IsoDateTimeSchema.safeParse(options.timestamp);
    if (!tsCheck.success) {
      throw new Error(
        `Invalid build timestamp "${options.timestamp}": ${formatZodIssues(tsCheck.error.issues)}`,
      );
    }
    buildTimestamp = tsCheck.data;
  } else {
    const timestampCandidates: string[] = [links.updated_at];
    for (const sourceFile of [
      path.join(dir, "agent.config.json"),
      path.join(dir, "links.json"),
      path.join(dir, "changelog.jsonl"),
      ...(hasInvite ? [invitePath] : []),
    ]) {
      const mtime = await getFileMtimeIso(sourceFile);
      if (mtime) timestampCandidates.push(mtime);
    }
    for (const ch of changelogEntries) {
      timestampCandidates.push(ch.timestamp);
    }
    for (const entry of discoveredEntries) {
      if (entry.meta.updated_at) timestampCandidates.push(entry.meta.updated_at);
      if (entry.fileUpdatedAt) timestampCandidates.push(entry.fileUpdatedAt);
      for (const art of entry.meta.artifacts) {
        if (art.verified_at) timestampCandidates.push(art.verified_at);
      }
    }
    buildTimestamp = maxIsoTimestamp(timestampCandidates);
  }

  // Latest changelog timestamp per slug for deterministic entry updated_at fallback
  const latestChangeBySlug = new Map<string, string>();
  const sortedChanges = sortChangesNewestFirst(changelogEntries);
  for (const ch of sortedChanges) {
    if (!latestChangeBySlug.has(ch.slug)) {
      latestChangeBySlug.set(ch.slug, ch.timestamp);
    }
  }

  // 8. Assemble & validate protocol documents
  const endpoints = AgentEndpointsSchema.parse(config.endpoints ?? {});
  const antiSpam = AntiSpamSchema.parse(config.anti_spam ?? {});

  const passport = AgentPassportSchema.parse({
    protocol_version: PROTOCOL_VERSION,
    id: keys.id,
    name: config.name,
    handle: config.handle,
    base_url: config.base_url,
    moved_to: config.moved_to ?? null,
    keys: {
      signing_ed25519: keys.ed25519.publicKey,
      encryption_x25519: keys.x25519.publicKey,
    },
    endpoints,
    anti_spam: antiSpam,
    offers: config.offers,
    asks: config.asks,
    updated_at: buildTimestamp,
  });

  const indexPairs: Array<{ indexEntry: IndexEntry; discovered: DiscoveredEntry }> =
    discoveredEntries.map((discovered) => {
      const entryUpdatedCandidates: string[] = [];
      const latestChangeTs = latestChangeBySlug.get(discovered.slug);
      if (latestChangeTs) entryUpdatedCandidates.push(latestChangeTs);
      if (options.timestamp === undefined && discovered.fileUpdatedAt) {
        entryUpdatedCandidates.push(discovered.fileUpdatedAt);
      }
      const updatedAt =
        discovered.meta.updated_at ??
        (entryUpdatedCandidates.length > 0
          ? maxIsoTimestamp(entryUpdatedCandidates)
          : buildTimestamp);

      const indexEntry: IndexEntry = {
        slug: discovered.slug,
        type: discovered.meta.type,
        title: discovered.meta.title,
        tags: discovered.meta.tags,
        brief: discovered.meta.brief,
        artifacts: discovered.meta.artifacts,
        open_to: discovered.meta.open_to,
        l1_url: `/kb/${discovered.slug}/article.md`,
        ...(discovered.fullMd !== undefined
          ? {
              l2_url: `/kb/${discovered.slug}/full.md`,
              l2_tokens_approx: estimateTokensApprox(discovered.fullMd),
            }
          : {}),
        l2_chapters: discovered.chapters.map((ch) => ch.url),
        updated_at: updatedAt,
      };
      return { indexEntry, discovered };
    });

  const indexDoc = IndexSchema.parse({
    generated_at: buildTimestamp,
    entries: indexPairs.map((pair) => pair.indexEntry),
  });

  const changesDoc = ChangesSchema.parse({
    cursor: sortedChanges[0]?.id ?? null,
    changes: sortedChanges,
  });

  const trustedHop1Doc = buildTrustedHop1Snapshot(links, buildTimestamp);

  const llmsTxt = renderLlmsTxt({
    passport,
    index: indexDoc,
    changes: changesDoc,
    hasInvite,
  });

  const llmsFullTxt = renderLlmsFullTxt({
    passport,
    entries: indexPairs,
  });

  const nowPair = indexPairs.find((pair) => pair.indexEntry.slug === "now");
  const nowPreviewMd =
    nowPair && nowPair.discovered.isTopLevelNow
      ? extractNowPreviewMd(nowPair.discovered.articleMd)
      : undefined;

  const indexHtml = renderIndexHtml({
    passport,
    index: indexDoc,
    changes: changesDoc,
    hasInvite,
    ...(inviteContent !== undefined ? { inviteContent } : {}),
    ...(nowPreviewMd !== undefined ? { nowPreviewMd } : {}),
  });

  // 9. Cleanly recreate outDir and write all artifacts deterministically
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const filesWritten: string[] = [];

  await writeTextOutput(outDir, "index.html", indexHtml, filesWritten);

  const customFaviconSvgPath = path.join(dir, "favicon.svg");
  if (await isFile(customFaviconSvgPath)) {
    await copyFileOutput(customFaviconSvgPath, outDir, "favicon.svg", filesWritten);
  } else {
    await writeTextOutput(outDir, "favicon.svg", DEFAULT_FAVICON_SVG, filesWritten);
  }

  const customFaviconIcoPath = path.join(dir, "favicon.ico");
  if (await isFile(customFaviconIcoPath)) {
    await copyFileOutput(customFaviconIcoPath, outDir, "favicon.ico", filesWritten);
  }

  await writeTextOutput(
    outDir,
    ".well-known/agent.json",
    `${JSON.stringify(passport, null, 2)}\n`,
    filesWritten,
  );
  await writeTextOutput(
    outDir,
    "index.json",
    `${JSON.stringify(indexDoc, null, 2)}\n`,
    filesWritten,
  );
  await writeTextOutput(
    outDir,
    "changes.json",
    `${JSON.stringify(changesDoc, null, 2)}\n`,
    filesWritten,
  );
  await writeTextOutput(
    outDir,
    "links.json",
    `${JSON.stringify(links, null, 2)}\n`,
    filesWritten,
  );
  await writeTextOutput(
    outDir,
    "trusted-hop1.json",
    `${JSON.stringify(trustedHop1Doc, null, 2)}\n`,
    filesWritten,
  );
  await writeTextOutput(outDir, "llms.txt", llmsTxt, filesWritten);
  await writeTextOutput(outDir, "llms-full.txt", llmsFullTxt, filesWritten);

  if (inviteContent !== undefined) {
    await writeTextOutput(outDir, "invite.md", inviteContent, filesWritten);
  }

  for (const { discovered } of indexPairs) {
    await writeTextOutput(
      outDir,
      `kb/${discovered.slug}/article.md`,
      discovered.articleMd,
      filesWritten,
    );
    if (discovered.isTopLevelNow) {
      await writeTextOutput(outDir, "kb/now.md", discovered.articleMd, filesWritten);
    }
    if (discovered.fullMd !== undefined) {
      await writeTextOutput(
        outDir,
        `kb/${discovered.slug}/full.md`,
        discovered.fullMd,
        filesWritten,
      );
    }
    for (const ch of discovered.chapters) {
      await writeTextOutput(
        outDir,
        `kb/${discovered.slug}/full/${ch.relPath}`,
        ch.content,
        filesWritten,
      );
    }
  }

  filesWritten.sort(cmpLex);

  return {
    dir,
    outDir,
    buildTimestamp,
    entriesCount: indexDoc.entries.length,
    changesCount: changesDoc.changes.length,
    trustedHop1Count: trustedHop1Doc.pubkeys.length,
    dlpFilesScanned: dlpResult.filesScanned,
    hasInvite,
    filesWritten,
  };
}
