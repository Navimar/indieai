import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  AgentConfigSchema,
  KbMetaSchema,
  LinksSchema,
  parseChangelogJsonl,
  type ChangeEntry,
  type DlpAllowlistEntry,
  type KbMeta,
  type LinkEntry,
  type MentionKind,
} from "@agentroll/protocol";
import {
  extractChangedSlugsFromFiles,
  getLastAuditPath,
  listGitFilesAtCommit,
  readGitFileAtCommit,
  runAudit,
  type AuditReport,
  type AuditVerdict,
} from "./audit.js";
import { postComment, type PostCommentOptions, type PostCommentResult } from "./comment.js";
import { deployNode, type DeployOptions, type DeployResult } from "./deploy.js";
import { LOCAL_STATE_DIR_NAME } from "./digest.js";
import {
  DENYLIST_REL_PATH,
  DlpViolationError,
  MIN_DENYLIST_TERM_LENGTH,
  loadNodeDenylist,
  scanNodeForDlp,
  type DlpFinding,
  type DlpScanResult,
} from "./dlp.js";
import { serializeJsonForScript } from "./index-i18n.js";
import type {
  CliCommandChecker,
  CliReaderRunner,
  LlmCliOption,
  LlmEffort,
} from "./llm.js";
import { sendMention, type SendMentionOptions, type SendMentionResult } from "./mentions.js";

export const LAST_REVIEW_FILE_NAME = "last-review.json";
export const DEFAULT_REVIEW_TIMEOUT_SEC = 1800;
const MAX_JSON_BODY_BYTES = 64 * 1024;
const MAX_REJECT_COMMENT_CHARS = 4000;
const MAX_DENYLIST_TERM_CHARS = 200;

export interface PendingReviewComment {
  nodeUrl: string;
  slug: string;
  body: string;
  replyTo?: string;
}

export interface PendingReviewMention {
  nodeUrl: string;
  kind?: MentionKind;
  targetUrl?: string;
  note?: string;
}

export type ReviewDecision = "PUBLISHED" | "REJECTED" | "TIMEOUT" | "HTML_GENERATED";

export interface ReviewServerInfo {
  host: string;
  port: number;
  token: string;
  baseUrl: string;
  url: string;
}

export interface ReviewDeployOutcome {
  deployed: boolean;
  deployedCommit?: string;
  statePath: string;
  totalFiles: number;
}

export interface ReviewOutgoingCommentOutcome {
  ok: boolean;
  endpointUrl?: string;
  commentId?: string;
  error?: string;
}

export interface ReviewOutgoingMentionOutcome {
  ok: boolean;
  endpointUrl?: string;
  mentionId?: string;
  challengeSolved?: boolean;
  error?: string;
}

export interface LastReviewRecord {
  version: 1;
  decision: Exclude<ReviewDecision, "HTML_GENERATED">;
  reviewedAt: string;
  dir: string;
  baseCommit: string | null;
  headCommit: string | null;
  filesChanged: string[];
  comment?: string;
  deploy?: ReviewDeployOutcome;
  outgoingComment?: ReviewOutgoingCommentOutcome;
  outgoingMention?: ReviewOutgoingMentionOutcome;
}

export interface ReviewResult {
  decision: ReviewDecision;
  exitCode: number;
  dir: string;
  reviewedAt: string;
  htmlPath?: string;
  reviewStatePath?: string;
  comment?: string;
  deploy?: ReviewDeployOutcome;
  outgoingComment?: ReviewOutgoingCommentOutcome;
  outgoingMention?: ReviewOutgoingMentionOutcome;
  report: AuditReport;
}

export interface RunReviewOptions {
  dir: string;
  base?: string;
  threshold?: number;
  llm?: boolean;
  noLlm?: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  htmlPath?: string;
  port?: number;
  noOpen?: boolean;
  timeoutSec?: number;
  json?: boolean;
  pendingComment?: PendingReviewComment;
  pendingMention?: PendingReviewMention;
  now?: Date;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  cliRunner?: CliReaderRunner;
  checkCliCommand?: CliCommandChecker;
  runWrangler?: DeployOptions["runWrangler"];
  deployImpl?: (options: DeployOptions) => Promise<DeployResult>;
  postCommentImpl?: (options: PostCommentOptions) => Promise<PostCommentResult>;
  sendMentionImpl?: (options: SendMentionOptions) => Promise<SendMentionResult>;
  openBrowser?: (url: string) => void | Promise<void>;
  onServerReady?: (info: ReviewServerInfo) => void | Promise<void>;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
}

export type MarkdownBlockKind =
  | "heading"
  | "paragraph"
  | "fenced-code"
  | "blockquote"
  | "list-item"
  | "table"
  | "hr";

export interface MarkdownBlock {
  kind: MarkdownBlockKind;
  raw: string;
  level?: number;
  lang?: string;
  ordered?: boolean;
  marker?: string;
}

export interface DiffMarkdownBlock {
  status: "unchanged" | "added" | "removed";
  block: MarkdownBlock;
}

export interface ReviewChapterModel {
  file: string;
  relName: string;
  status: "added" | "modified" | "removed" | "unchanged";
  blocked: boolean;
  dlpFindings: DlpFinding[];
  diffHtml: string;
  cleanHtml: string;
}

export interface ReviewKbMetaDiff {
  file: string;
  status: "added" | "modified" | "removed" | "unchanged";
  blocked: boolean;
  dlpFindings: DlpFinding[];
  current: KbMeta | null;
  base: KbMeta | null;
  rawFallbackDiffHtml?: string;
  rawFallbackCleanHtml?: string;
}

export interface ReviewKbEntrySection {
  id: string;
  kind: "kb-entry";
  slug: string;
  title: string;
  files: string[];
  meta: ReviewKbMetaDiff | null;
  article: {
    file: string;
    status: "added" | "modified" | "removed" | "unchanged";
    blocked: boolean;
    dlpFindings: DlpFinding[];
    diffHtml: string;
    cleanHtml: string;
  } | null;
  chapters: ReviewChapterModel[];
}

export interface ReviewMarkdownSection {
  id: string;
  kind: "markdown";
  file: string;
  title: string;
  subtitle: string;
  files: string[];
  status: "added" | "modified" | "removed" | "unchanged";
  blocked: boolean;
  dlpFindings: DlpFinding[];
  diffHtml: string;
  cleanHtml: string;
}

export interface ReviewLinkDiffItem {
  status: "added" | "modified" | "removed" | "unchanged";
  current?: LinkEntry;
  previous?: LinkEntry;
}

export interface ReviewLinksSection {
  id: string;
  kind: "links";
  file: string;
  title: string;
  files: string[];
  blocked: boolean;
  dlpFindings: DlpFinding[];
  items: ReviewLinkDiffItem[];
}

export interface ReviewChangelogDiffItem {
  status: "added" | "removed" | "unchanged";
  entry: ChangeEntry;
}

export interface ReviewChangelogSection {
  id: string;
  kind: "changelog";
  file: string;
  title: string;
  files: string[];
  blocked: boolean;
  dlpFindings: DlpFinding[];
  items: ReviewChangelogDiffItem[];
}

export interface ReviewConfigFieldDiff {
  key: string;
  status: "added" | "modified" | "removed" | "unchanged";
  before?: string;
  after?: string;
}

export interface ReviewConfigSection {
  id: string;
  kind: "config";
  file: string;
  title: string;
  files: string[];
  blocked: boolean;
  dlpFindings: DlpFinding[];
  fields: ReviewConfigFieldDiff[];
}

export type ReviewSection =
  | ReviewKbEntrySection
  | ReviewMarkdownSection
  | ReviewLinksSection
  | ReviewChangelogSection
  | ReviewConfigSection;

export interface ReviewNodeMetadata {
  name?: string;
  handle?: string;
  baseUrl?: string;
}

export interface ReviewViewModel {
  mode: "live" | "static";
  generatedAt: string;
  node: ReviewNodeMetadata;
  report: AuditReport;
  sections: ReviewSection[];
  denylistTermsCount: number;
  pendingComment?: PendingReviewComment;
  pendingMention?: PendingReviewMention;
}

export function getLastReviewPath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, LAST_REVIEW_FILE_NAME);
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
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

async function readOptionalUtf8(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeHref(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    if (trimmed.startsWith("//")) return null;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function renderReviewInlineMarkdown(rawText: string): string {
  const codeSpans: string[] = [];
  const withCodePlaceholders = rawText.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Escape all remaining raw HTML first to prevent XSS
  let html = escapeHtml(withCodePlaceholders);

  // Images: render safely without external network fetches
  html = html.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_m, alt: string, url: string) => {
    const cleanAlt = alt.trim() || "image";
    return `<span class="md-img-placeholder">[img: ${cleanAlt} — ${url}]</span>`;
  });

  // Links: strictly validate protocol
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, encodedUrl: string) => {
    const unescapedUrl = encodedUrl
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    const safeUrl = sanitizeHref(unescapedUrl);
    if (!safeUrl) {
      return `${label} (${encodedUrl})`;
    }
    return `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // Auto-link bare http(s) URLs not already inside href="..."
  html = html.replace(
    /(^|[\s(>])(https?:\/\/[^\s<)"']+)/g,
    (_m, prefix: string, rawUrl: string) => {
      const unescapedUrl = rawUrl.replace(/&amp;/g, "&");
      const safeUrl = sanitizeHref(unescapedUrl);
      if (!safeUrl) return `${prefix}${rawUrl}`;
      return `${prefix}<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${rawUrl}</a>`;
    },
  );

  // Strong, italic, strikethrough
  html = html.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  html = html.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "<em>$1</em>");

  // Restore inline code spans
  html = html.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => {
    return codeSpans[Number(idxStr)] ?? "";
  });

  return html;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("-")) return false;
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/.test(trimmed);
}

function isListStartLine(line: string): { ordered: boolean; marker: string } | null {
  const ulMatch = /^(\s*)([-*+])\s+/.exec(line);
  if (ulMatch && (ulMatch[1]?.length ?? 0) < 4) {
    return { ordered: false, marker: "•" };
  }
  const olMatch = /^(\s*)(\d+\.)\s+/.exec(line);
  if (olMatch && (olMatch[1]?.length ?? 0) < 4) {
    return { ordered: true, marker: olMatch[2]! };
  }
  return null;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2] ?? "";
      const chunk: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        chunk.push(cur);
        i += 1;
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        if (closeRe.test(cur)) {
          break;
        }
      }
      blocks.push({
        kind: "fenced-code",
        raw: chunk.join("\n"),
        ...(lang ? { lang } : {}),
      });
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      blocks.push({ kind: "hr", raw: trimmed });
      i += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1]!.length,
        raw: trimmed,
      });
      i += 1;
      continue;
    }

    // Table (header + separator + rows)
    if (
      trimmed.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const chunk: string[] = [line, lines[i + 1]!];
      i += 2;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (cur.trim().length === 0 || !cur.includes("|")) break;
        chunk.push(cur);
        i += 1;
      }
      blocks.push({ kind: "table", raw: chunk.join("\n") });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const chunk: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        chunk.push(lines[i]!);
        i += 1;
      }
      blocks.push({ kind: "blockquote", raw: chunk.join("\n") });
      continue;
    }

    // Individual top-level list item (enables per-bullet diff highlights!)
    const listInfo = isListStartLine(line);
    if (listInfo) {
      const chunk: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        const curTrim = cur.trim();
        if (curTrim.length === 0) break;
        if (isListStartLine(cur) && !/^\s{2,}/.test(cur)) break;
        if (/^(#{1,6}\s|```|~~~|>|\s*(?:---+|\*\*\*+|___+)\s*$)/.test(curTrim)) break;
        chunk.push(cur);
        i += 1;
      }
      blocks.push({
        kind: "list-item",
        ordered: listInfo.ordered,
        marker: listInfo.marker,
        raw: chunk.join("\n"),
      });
      continue;
    }

    // Paragraph
    const chunk: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const cur = lines[i]!;
      const curTrim = cur.trim();
      if (curTrim.length === 0) break;
      if (
        /^(`{3,}|~{3,})/.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        /^(?:---+|\*\*\*+|___+)\s*$/.test(curTrim) ||
        curTrim.startsWith(">") ||
        isListStartLine(cur) !== null ||
        (curTrim.includes("|") &&
          i + 1 < lines.length &&
          isTableSeparatorLine(lines[i + 1]!))
      ) {
        break;
      }
      chunk.push(cur);
      i += 1;
    }
    blocks.push({ kind: "paragraph", raw: chunk.join("\n") });
  }

  return blocks;
}

function normalizeBlockKey(block: MarkdownBlock): string {
  return `${block.kind}\u0000${block.raw.trim()}`;
}

export function diffMarkdownBlocks(
  baseBlocks: readonly MarkdownBlock[],
  currentBlocks: readonly MarkdownBlock[],
): DiffMarkdownBlock[] {
  const result: DiffMarkdownBlock[] = [];
  const aKeys = baseBlocks.map(normalizeBlockKey);
  const bKeys = currentBlocks.map(normalizeBlockKey);

  // Trim common prefix
  let prefix = 0;
  while (
    prefix < baseBlocks.length &&
    prefix < currentBlocks.length &&
    aKeys[prefix] === bKeys[prefix]
  ) {
    result.push({ status: "unchanged", block: currentBlocks[prefix]! });
    prefix += 1;
  }

  // Trim common suffix
  let suffix = 0;
  while (
    suffix < baseBlocks.length - prefix &&
    suffix < currentBlocks.length - prefix &&
    aKeys[baseBlocks.length - 1 - suffix] === bKeys[currentBlocks.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const aSlice = baseBlocks.slice(prefix, baseBlocks.length - suffix);
  const bSlice = currentBlocks.slice(prefix, currentBlocks.length - suffix);
  const aSliceKeys = aKeys.slice(prefix, baseBlocks.length - suffix);
  const bSliceKeys = bKeys.slice(prefix, currentBlocks.length - suffix);

  const m = aSlice.length;
  const n = bSlice.length;

  if (m === 0) {
    for (const block of bSlice) {
      result.push({ status: "added", block });
    }
  } else if (n === 0) {
    for (const block of aSlice) {
      result.push({ status: "removed", block });
    }
  } else if (m * n <= 250_000) {
    // Classic LCS DP over middle slice
    const dp = new Uint32Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (aSliceKeys[i] === bSliceKeys[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aSliceKeys[i] === bSliceKeys[j]) {
        result.push({ status: "unchanged", block: bSlice[j]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
        result.push({ status: "removed", block: aSlice[i]! });
        i += 1;
      } else {
        result.push({ status: "added", block: bSlice[j]! });
        j += 1;
      }
    }
    while (i < m) {
      result.push({ status: "removed", block: aSlice[i]! });
      i += 1;
    }
    while (j < n) {
      result.push({ status: "added", block: bSlice[j]! });
      j += 1;
    }
  } else {
    // Safe fallback for giant documents: mark remaining removed then added
    for (const block of aSlice) {
      result.push({ status: "removed", block });
    }
    for (const block of bSlice) {
      result.push({ status: "added", block });
    }
  }

  // Append common suffix
  for (let k = currentBlocks.length - suffix; k < currentBlocks.length; k += 1) {
    result.push({ status: "unchanged", block: currentBlocks[k]! });
  }

  return result;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

export function renderMarkdownBlock(block: MarkdownBlock): string {
  switch (block.kind) {
    case "heading": {
      const level = Math.min(6, Math.max(1, block.level ?? 2));
      const text = block.raw.replace(/^#{1,6}\s+/, "").replace(/\s*#+$/, "");
      return `<h${level} class="md-h md-h${level}">${renderReviewInlineMarkdown(text)}</h${level}>`;
    }
    case "hr":
      return `<hr class="md-hr" />`;
    case "fenced-code": {
      const lines = block.raw.split("\n");
      const inner = lines.slice(1, lines.length > 1 && /^\s*(?:`{3,}|~{3,})\s*$/.test(lines[lines.length - 1]!) ? -1 : undefined);
      const langBadge = block.lang ? `<div class="md-code-lang">${escapeHtml(block.lang)}</div>` : "";
      return `<div class="md-code-wrap">${langBadge}<pre class="md-pre"><code>${escapeHtml(inner.join("\n"))}</code></pre></div>`;
    }
    case "blockquote": {
      const stripped = block.raw
        .split("\n")
        .map((line) => line.replace(/^\s*>\s?/, ""))
        .join("\n");
      return `<blockquote class="md-quote">${renderReviewInlineMarkdown(stripped).replace(/\n/g, "<br />")}</blockquote>`;
    }
    case "table": {
      const lines = block.raw.split("\n").filter((l) => l.trim().length > 0);
      const headerCells = splitTableRow(lines[0] ?? "");
      const bodyRows = lines.slice(2).map(splitTableRow);
      const thead = `<thead><tr>${headerCells.map((c) => `<th>${renderReviewInlineMarkdown(c)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((row) => `<tr>${row.map((c) => `<td>${renderReviewInlineMarkdown(c)}</td>`).join("")}</tr>`)
        .join("")}</tbody>`;
      return `<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`;
    }
    case "list-item": {
      const lines = block.raw.split("\n");
      const firstLine = (lines[0] ?? "").replace(/^\s*(?:[-*+]|\d+\.)\s+/, "");
      const rest = lines.slice(1).map((l) => l.replace(/^\s{2,4}/, ""));
      const bodyHtml = [firstLine, ...rest].map((l) => renderReviewInlineMarkdown(l)).join("<br />");
      const marker = escapeHtml(block.marker ?? "•");
      return `<div class="md-li"><span class="md-li-marker">${marker}</span><div class="md-li-body">${bodyHtml}</div></div>`;
    }
    case "paragraph":
    default: {
      const text = block.raw
        .split("\n")
        .map((line) => renderReviewInlineMarkdown(line))
        .join("<br />");
      return `<p class="md-p">${text}</p>`;
    }
  }
}

export function renderMarkdownDocumentDiff(
  baseContent: string | null,
  currentContent: string | null,
): { diffHtml: string; cleanHtml: string } {
  const baseBlocks = baseContent !== null ? parseMarkdownBlocks(baseContent) : [];
  const currentBlocks = currentContent !== null ? parseMarkdownBlocks(currentContent) : [];

  const cleanHtml =
    currentBlocks.length > 0
      ? currentBlocks.map((b) => `<div class="md-block">${renderMarkdownBlock(b)}</div>`).join("\n")
      : `<p class="muted-empty">Файл удалён или пуст.</p>`;

  const diffBlocks = diffMarkdownBlocks(baseBlocks, currentBlocks);
  const diffHtml =
    diffBlocks.length > 0
      ? diffBlocks
          .map((item) => {
            const statusClass =
              item.status === "added"
                ? "diff-block diff-added"
                : item.status === "removed"
                  ? "diff-block diff-removed"
                  : "diff-block diff-unchanged";
            return `<div class="${statusClass}">${renderMarkdownBlock(item.block)}</div>`;
          })
          .join("\n")
      : `<p class="muted-empty">Пустой документ.</p>`;

  return { diffHtml, cleanHtml };
}

function classifyFileStatus(
  baseContent: string | null,
  currentContent: string | null,
): "added" | "modified" | "removed" | "unchanged" {
  if (baseContent === null && currentContent !== null) return "added";
  if (baseContent !== null && currentContent === null) return "removed";
  if (baseContent !== currentContent) return "modified";
  return "unchanged";
}

function sortChapterRelPaths(paths: readonly string[]): string[] {
  return [...paths].sort((a, b) => {
    if (a === "index.md" && b !== "index.md") return -1;
    if (a !== "index.md" && b === "index.md") return 1;
    return cmpLex(a, b);
  });
}

async function collectMarkdownFilesRecursive(
  baseDir: string,
  currentDir: string,
  out: string[],
): Promise<void> {
  if (!(await isDirectory(currentDir))) return;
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

async function readNodeMetadata(dir: string): Promise<ReviewNodeMetadata> {
  const raw = await readOptionalUtf8(path.join(dir, "agent.config.json"));
  if (!raw) return {};
  try {
    const parsed = AgentConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return {};
    return {
      name: parsed.data.name,
      handle: parsed.data.handle,
      baseUrl: parsed.data.base_url,
    };
  } catch {
    return {};
  }
}

function findingsForFile(findings: readonly DlpFinding[], file: string): DlpFinding[] {
  const normalized = toPosix(file);
  return findings.filter((f) => toPosix(f.file) === normalized);
}

function normalizeUrlKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "";
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, "").toLowerCase();
  }
}

function makeSectionId(prefix: string, raw: string): string {
  return `${prefix}-${raw.replace(/[^a-zA-Z0-9_-]+/g, "-")}`;
}

export async function buildReviewSections(
  dir: string,
  report: AuditReport,
): Promise<ReviewSection[]> {
  const sections: ReviewSection[] = [];
  const changedSet = new Set(report.filesChanged.map(toPosix));
  const blockedFiles = new Set(report.dlpFindings.map((f) => toPosix(f.file)));

  const readBase = async (relFile: string): Promise<string | null> => {
    if (!report.baseCommit) return null;
    return readGitFileAtCommit(dir, report.baseCommit, relFile);
  };

  // 1. kb/now.md first if changed
  if (changedSet.has("kb/now.md")) {
    const file = "kb/now.md";
    const fileFindings = findingsForFile(report.dlpFindings, file);
    const blocked = blockedFiles.has(file);
    const baseContent = blocked ? null : await readBase(file);
    const currentContent = blocked ? null : await readOptionalUtf8(path.join(dir, file));
    const rendered = blocked
      ? { diffHtml: "", cleanHtml: "" }
      : renderMarkdownDocumentDiff(baseContent, currentContent);
    sections.push({
      id: "sec-now",
      kind: "markdown",
      file,
      title: "now.md",
      subtitle: "Текущий фокус узла (kb/now.md)",
      files: [file],
      status: blocked ? "modified" : classifyFileStatus(baseContent, currentContent),
      blocked,
      dlpFindings: fileFindings,
      diffHtml: rendered.diffHtml,
      cleanHtml: rendered.cleanHtml,
    });
  }

  // 2. Changed KB entries (excluding "now")
  const changedSlugs = extractChangedSlugsFromFiles(report.filesChanged).filter((s) => s !== "now");
  for (const slug of changedSlugs) {
    const metaFile = `kb/${slug}/meta.json`;
    const articleFile = `kb/${slug}/article.md`;
    const fullDirPrefix = `kb/${slug}/full/`;
    const fullSingleFile = `kb/${slug}/full.md`;

    const entryFiles = new Set<string>();
    for (const f of changedSet) {
      if (f === metaFile || f === articleFile || f === fullSingleFile || f.startsWith(fullDirPrefix)) {
        entryFiles.add(f);
      }
    }

    // Load meta.json
    const metaBlocked = blockedFiles.has(metaFile);
    const metaFindings = findingsForFile(report.dlpFindings, metaFile);
    const metaBaseRaw = metaBlocked ? null : await readBase(metaFile);
    const metaCurrRaw = metaBlocked ? null : await readOptionalUtf8(path.join(dir, metaFile));
    let metaModel: ReviewKbMetaDiff | null = null;
    let entryTitle = slug;

    if (metaBlocked || metaBaseRaw !== null || metaCurrRaw !== null) {
      entryFiles.add(metaFile);
      let currentMeta: KbMeta | null = null;
      let baseMeta: KbMeta | null = null;
      if (!metaBlocked && metaCurrRaw !== null) {
        try {
          const parsed = KbMetaSchema.safeParse(JSON.parse(metaCurrRaw));
          if (parsed.success) {
            currentMeta = parsed.data;
            entryTitle = parsed.data.title;
          }
        } catch {
          // fallback
        }
      }
      if (!metaBlocked && metaBaseRaw !== null) {
        try {
          const parsed = KbMetaSchema.safeParse(JSON.parse(metaBaseRaw));
          if (parsed.success) {
            baseMeta = parsed.data;
            if (!currentMeta) entryTitle = parsed.data.title;
          }
        } catch {
          // fallback
        }
      }

      const fallbackRendered =
        !metaBlocked && !currentMeta && !baseMeta
          ? renderMarkdownDocumentDiff(
              metaBaseRaw !== null ? `\`\`\`json\n${metaBaseRaw}\n\`\`\`` : null,
              metaCurrRaw !== null ? `\`\`\`json\n${metaCurrRaw}\n\`\`\`` : null,
            )
          : undefined;

      metaModel = {
        file: metaFile,
        status: metaBlocked ? "modified" : classifyFileStatus(metaBaseRaw, metaCurrRaw),
        blocked: metaBlocked,
        dlpFindings: metaFindings,
        current: currentMeta,
        base: baseMeta,
        ...(fallbackRendered
          ? {
              rawFallbackDiffHtml: fallbackRendered.diffHtml,
              rawFallbackCleanHtml: fallbackRendered.cleanHtml,
            }
          : {}),
      };
    }

    // Load article.md
    const artBlocked = blockedFiles.has(articleFile);
    const artFindings = findingsForFile(report.dlpFindings, articleFile);
    const artBaseRaw = artBlocked ? null : await readBase(articleFile);
    const artCurrRaw = artBlocked ? null : await readOptionalUtf8(path.join(dir, articleFile));
    let articleModel: ReviewKbEntrySection["article"] = null;
    if (artBlocked || artBaseRaw !== null || artCurrRaw !== null) {
      entryFiles.add(articleFile);
      const rendered = artBlocked
        ? { diffHtml: "", cleanHtml: "" }
        : renderMarkdownDocumentDiff(artBaseRaw, artCurrRaw);
      articleModel = {
        file: articleFile,
        status: artBlocked ? "modified" : classifyFileStatus(artBaseRaw, artCurrRaw),
        blocked: artBlocked,
        dlpFindings: artFindings,
        diffHtml: rendered.diffHtml,
        cleanHtml: rendered.cleanHtml,
      };
    }

    // Load L2 chapters (full/*.md + optional full.md)
    const chapterRelNamesSet = new Set<string>();
    const fullDirAbs = path.join(dir, "kb", slug, "full");
    const currChapterRelPaths: string[] = [];
    await collectMarkdownFilesRecursive(fullDirAbs, fullDirAbs, currChapterRelPaths);
    for (const rel of currChapterRelPaths) {
      chapterRelNamesSet.add(rel);
    }

    if (report.baseCommit) {
      const baseChapterFiles = await listGitFilesAtCommit(dir, report.baseCommit, `kb/${slug}/full`);
      for (const gitPath of baseChapterFiles) {
        if (gitPath.startsWith(fullDirPrefix) && gitPath.toLowerCase().endsWith(".md")) {
          chapterRelNamesSet.add(gitPath.slice(fullDirPrefix.length));
        }
      }
    }

    const sortedChapterRelNames = sortChapterRelPaths([...chapterRelNamesSet]);
    const chapters: ReviewChapterModel[] = [];

    for (const relName of sortedChapterRelNames) {
      const chFile = `${fullDirPrefix}${relName}`;
      entryFiles.add(chFile);
      const chBlocked = blockedFiles.has(chFile);
      const chFindings = findingsForFile(report.dlpFindings, chFile);
      const chBase = chBlocked ? null : await readBase(chFile);
      const chCurr = chBlocked ? null : await readOptionalUtf8(path.join(dir, chFile));
      const rendered = chBlocked
        ? { diffHtml: "", cleanHtml: "" }
        : renderMarkdownDocumentDiff(chBase, chCurr);
      chapters.push({
        file: chFile,
        relName,
        status: chBlocked ? "modified" : classifyFileStatus(chBase, chCurr),
        blocked: chBlocked,
        dlpFindings: chFindings,
        diffHtml: rendered.diffHtml,
        cleanHtml: rendered.cleanHtml,
      });
    }

    // Optional single full.md
    if (
      changedSet.has(fullSingleFile) ||
      (await isFile(path.join(dir, fullSingleFile)))
    ) {
      entryFiles.add(fullSingleFile);
      const chBlocked = blockedFiles.has(fullSingleFile);
      const chFindings = findingsForFile(report.dlpFindings, fullSingleFile);
      const chBase = chBlocked ? null : await readBase(fullSingleFile);
      const chCurr = chBlocked ? null : await readOptionalUtf8(path.join(dir, fullSingleFile));
      const rendered = chBlocked
        ? { diffHtml: "", cleanHtml: "" }
        : renderMarkdownDocumentDiff(chBase, chCurr);
      chapters.push({
        file: fullSingleFile,
        relName: "full.md",
        status: chBlocked ? "modified" : classifyFileStatus(chBase, chCurr),
        blocked: chBlocked,
        dlpFindings: chFindings,
        diffHtml: rendered.diffHtml,
        cleanHtml: rendered.cleanHtml,
      });
    }

    sections.push({
      id: makeSectionId("sec-kb", slug),
      kind: "kb-entry",
      slug,
      title: entryTitle,
      files: [...entryFiles].sort(cmpLex),
      meta: metaModel,
      article: articleModel,
      chapters,
    });
  }

  // 3. links.json if changed
  if (changedSet.has("links.json")) {
    const file = "links.json";
    const blocked = blockedFiles.has(file);
    const fileFindings = findingsForFile(report.dlpFindings, file);
    const items: ReviewLinkDiffItem[] = [];

    if (!blocked) {
      const baseRaw = await readBase(file);
      const currRaw = await readOptionalUtf8(path.join(dir, file));
      const parseLinks = (raw: string | null): LinkEntry[] => {
        if (!raw) return [];
        try {
          const parsed = LinksSchema.safeParse(JSON.parse(raw));
          return parsed.success ? parsed.data.links : [];
        } catch {
          return [];
        }
      };
      const baseLinks = parseLinks(baseRaw);
      const currLinks = parseLinks(currRaw);
      const baseMap = new Map<string, LinkEntry>();
      for (const l of baseLinks) {
        baseMap.set(normalizeUrlKey(l.url), l);
      }
      const seen = new Set<string>();
      for (const l of currLinks) {
        const key = normalizeUrlKey(l.url);
        seen.add(key);
        const prev = baseMap.get(key);
        if (!prev) {
          items.push({ status: "added", current: l });
        } else if (JSON.stringify(prev) !== JSON.stringify(l)) {
          items.push({ status: "modified", current: l, previous: prev });
        } else {
          items.push({ status: "unchanged", current: l });
        }
      }
      for (const prev of baseLinks) {
        const key = normalizeUrlKey(prev.url);
        if (!seen.has(key)) {
          items.push({ status: "removed", previous: prev });
        }
      }
    }

    sections.push({
      id: "sec-links",
      kind: "links",
      file,
      title: "links.json",
      files: [file],
      blocked,
      dlpFindings: fileFindings,
      items,
    });
  }

  // 4. changelog.jsonl if changed
  if (changedSet.has("changelog.jsonl")) {
    const file = "changelog.jsonl";
    const blocked = blockedFiles.has(file);
    const fileFindings = findingsForFile(report.dlpFindings, file);
    const items: ReviewChangelogDiffItem[] = [];

    if (!blocked) {
      const baseRaw = await readBase(file);
      const currRaw = await readOptionalUtf8(path.join(dir, file));
      const parseLog = (raw: string | null): ChangeEntry[] => {
        if (!raw) return [];
        try {
          return parseChangelogJsonl(raw);
        } catch {
          return [];
        }
      };
      const baseEntries = parseLog(baseRaw);
      const currEntries = parseLog(currRaw);
      const baseIds = new Set(baseEntries.map((e) => e.id));
      const currIds = new Set(currEntries.map((e) => e.id));

      for (const entry of [...currEntries].reverse()) {
        items.push({
          status: baseIds.has(entry.id) ? "unchanged" : "added",
          entry,
        });
      }
      for (const entry of [...baseEntries].reverse()) {
        if (!currIds.has(entry.id)) {
          items.push({ status: "removed", entry });
        }
      }
    }

    sections.push({
      id: "sec-changelog",
      kind: "changelog",
      file,
      title: "changelog.jsonl",
      files: [file],
      blocked,
      dlpFindings: fileFindings,
      items,
    });
  }

  // 5. invite.md if changed
  if (changedSet.has("invite.md")) {
    const file = "invite.md";
    const blocked = blockedFiles.has(file);
    const fileFindings = findingsForFile(report.dlpFindings, file);
    const baseContent = blocked ? null : await readBase(file);
    const currentContent = blocked ? null : await readOptionalUtf8(path.join(dir, file));
    const rendered = blocked
      ? { diffHtml: "", cleanHtml: "" }
      : renderMarkdownDocumentDiff(baseContent, currentContent);
    sections.push({
      id: "sec-invite",
      kind: "markdown",
      file,
      title: "invite.md",
      subtitle: "Приглашение на узел (invite.md)",
      files: [file],
      status: blocked ? "modified" : classifyFileStatus(baseContent, currentContent),
      blocked,
      dlpFindings: fileFindings,
      diffHtml: rendered.diffHtml,
      cleanHtml: rendered.cleanHtml,
    });
  }

  // 6. agent.config.json if changed
  if (changedSet.has("agent.config.json")) {
    const file = "agent.config.json";
    const blocked = blockedFiles.has(file);
    const fileFindings = findingsForFile(report.dlpFindings, file);
    const fields: ReviewConfigFieldDiff[] = [];

    if (!blocked) {
      const baseRaw = await readBase(file);
      const currRaw = await readOptionalUtf8(path.join(dir, file));
      const parseObj = (raw: string | null): Record<string, unknown> => {
        if (!raw) return {};
        try {
          const v = JSON.parse(raw);
          return typeof v === "object" && v !== null && !Array.isArray(v)
            ? (v as Record<string, unknown>)
            : {};
        } catch {
          return {};
        }
      };
      const baseObj = parseObj(baseRaw);
      const currObj = parseObj(currRaw);
      const keys = [...new Set([...Object.keys(baseObj), ...Object.keys(currObj)])].sort(cmpLex);
      for (const key of keys) {
        const hasBase = Object.prototype.hasOwnProperty.call(baseObj, key);
        const hasCurr = Object.prototype.hasOwnProperty.call(currObj, key);
        const before = hasBase ? JSON.stringify(baseObj[key], null, 2) : undefined;
        const after = hasCurr ? JSON.stringify(currObj[key], null, 2) : undefined;
        let status: ReviewConfigFieldDiff["status"] = "unchanged";
        if (!hasBase && hasCurr) status = "added";
        else if (hasBase && !hasCurr) status = "removed";
        else if (before !== after) status = "modified";
        fields.push({
          key,
          status,
          ...(before !== undefined ? { before } : {}),
          ...(after !== undefined ? { after } : {}),
        });
      }
    }

    sections.push({
      id: "sec-config",
      kind: "config",
      file,
      title: "agent.config.json",
      files: [file],
      blocked,
      dlpFindings: fileFindings,
      fields,
    });
  }

  return sections;
}

function renderDlpBlockedBox(file: string, findings: readonly DlpFinding[]): string {
  const listHtml = findings
    .map(
      (f) =>
        `<li><code>${escapeHtml(`${f.file}:${f.line}:${f.column}`)}</code> <span class="badge badge-red">${escapeHtml(
          f.rule,
        )}</span> ${escapeHtml(f.reason)} <code class="redacted-match">${escapeHtml(f.match)}</code></li>`,
    )
    .join("");
  return `<div class="dlp-file-blocked" data-blocked-file="${escapeHtml(file)}">
    <div class="dlp-file-blocked-title">Содержимое скрыто: сработал 0-token DLP / denylist</div>
    <p class="dlp-file-blocked-note">Исходный текст этого файла не включается в экран ревью, чтобы секреты или стоп-слова не утекли.</p>
    <ul class="dlp-findings-list">${listHtml}</ul>
  </div>`;
}

function renderMetaCardHtml(meta: ReviewKbMetaDiff, mode: "diff" | "clean"): string {
  if (meta.blocked) {
    return renderDlpBlockedBox(meta.file, meta.dlpFindings);
  }
  if (!meta.current && !meta.base) {
    return mode === "diff"
      ? (meta.rawFallbackDiffHtml ?? `<p class="muted-empty">meta.json отсутствует.</p>`)
      : (meta.rawFallbackCleanHtml ?? `<p class="muted-empty">meta.json отсутствует.</p>`);
  }

  const curr = meta.current;
  const base = meta.base;
  if (mode === "clean" && !curr) {
    return `<p class="muted-empty">Запись удалена.</p>`;
  }

  const display = curr ?? base!;
  const isNew = !base && !!curr;
  const isRemoved = !!base && !curr;

  const fieldChanged = (key: keyof KbMeta): boolean => {
    if (mode !== "diff") return false;
    if (isNew) return true;
    if (!base || !curr) return false;
    return JSON.stringify(base[key]) !== JSON.stringify(curr[key]);
  };

  const wrapField = (changed: boolean, inner: string): string => {
    if (mode !== "diff") return `<div class="meta-field">${inner}</div>`;
    if (isRemoved) return `<div class="meta-field diff-block diff-removed">${inner}</div>`;
    if (changed) return `<div class="meta-field diff-block diff-added">${inner}</div>`;
    return `<div class="meta-field">${inner}</div>`;
  };

  const tagsHtml = display.tags
    .map((t) => {
      const isAddedTag = mode === "diff" && (!base || !base.tags.includes(t));
      return `<span class="tag-pill${isAddedTag ? " tag-added" : ""}">${escapeHtml(t)}</span>`;
    })
    .join("");

  const removedTagsHtml =
    mode === "diff" && base && curr
      ? base.tags
          .filter((t) => !curr.tags.includes(t))
          .map((t) => `<span class="tag-pill tag-removed">${escapeHtml(t)}</span>`)
          .join("")
      : "";

  const artifactsHtml =
    display.artifacts.length > 0
      ? `<ul class="meta-artifacts">${display.artifacts
          .map((art) => {
            const safeUrl = sanitizeHref(art.url);
            const urlPart = safeUrl
              ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
                  art.label,
                )}</a>`
              : escapeHtml(`${art.label} (${art.url})`);
            return `<li><span class="badge badge-cyan">${escapeHtml(art.kind)}</span> ${urlPart}${
              art.verified_at
                ? ` <span class="muted-meta">verified ${escapeHtml(art.verified_at)}</span>`
                : ""
            }</li>`;
          })
          .join("")}</ul>`
      : `<span class="muted-meta">Нет артефактов</span>`;

  const openToHtml =
    display.open_to.length > 0
      ? display.open_to.map((item) => `<span class="tag-pill">${escapeHtml(item)}</span>`).join("")
      : `<span class="muted-meta">—</span>`;

  return `<div class="l0-card${mode === "diff" && isNew ? " l0-card-new" : ""}${
    mode === "diff" && isRemoved ? " l0-card-removed" : ""
  }">
    <div class="l0-header">
      <span class="badge badge-yellow">L0 // ${escapeHtml(display.type)}</span>
      <span class="mono-dim">${escapeHtml(display.slug ?? "")}</span>
      ${display.updated_at ? `<span class="mono-dim l0-updated">updated ${escapeHtml(display.updated_at)}</span>` : ""}
    </div>
    ${wrapField(fieldChanged("title"), `<h3 class="l0-title">${escapeHtml(display.title)}</h3>`)}
    ${wrapField(
      fieldChanged("brief"),
      `<p class="l0-brief">${escapeHtml(display.brief)}</p>${
        mode === "diff" && base && curr && base.brief !== curr.brief
          ? `<p class="l0-brief-old">${escapeHtml(base.brief)}</p>`
          : ""
      }`,
    )}
    ${wrapField(
      fieldChanged("tags"),
      `<div class="meta-row"><span class="meta-label">Tags</span><div class="pill-wrap">${tagsHtml}${removedTagsHtml}</div></div>`,
    )}
    ${wrapField(
      fieldChanged("open_to"),
      `<div class="meta-row"><span class="meta-label">Open to</span><div class="pill-wrap">${openToHtml}</div></div>`,
    )}
    ${wrapField(
      fieldChanged("artifacts"),
      `<div class="meta-row"><span class="meta-label">Artifacts</span><div>${artifactsHtml}</div></div>`,
    )}
  </div>`;
}

function renderStatusPill(status: "added" | "modified" | "removed" | "unchanged"): string {
  if (status === "added") return `<span class="badge badge-green">NEW</span>`;
  if (status === "modified") return `<span class="badge badge-amber">UPDATED</span>`;
  if (status === "removed") return `<span class="badge badge-red">REMOVED</span>`;
  return `<span class="badge badge-muted">UNCHANGED</span>`;
}

function renderSectionHtml(section: ReviewSection, isActive: boolean): string {
  const activeClass = isActive ? " is-active" : "";

  if (section.kind === "kb-entry") {
    const metaBlock = section.meta
      ? `<div class="file-card" data-file="${escapeHtml(section.meta.file)}">
          <div class="file-card-head">
            <span class="file-path">${escapeHtml(section.meta.file)}</span>
            <span class="file-role">L0 Карточка</span>
            ${renderStatusPill(section.meta.status)}
          </div>
          <div class="view-diff">${renderMetaCardHtml(section.meta, "diff")}</div>
          <div class="view-clean">${renderMetaCardHtml(section.meta, "clean")}</div>
        </div>`
      : "";

    const articleBlock = section.article
      ? `<div class="file-card" data-file="${escapeHtml(section.article.file)}">
          <div class="file-card-head">
            <span class="file-path">${escapeHtml(section.article.file)}</span>
            <span class="file-role">L1 Статья</span>
            ${renderStatusPill(section.article.status)}
          </div>
          ${
            section.article.blocked
              ? renderDlpBlockedBox(section.article.file, section.article.dlpFindings)
              : `<div class="md-content view-diff">${section.article.diffHtml}</div>
                 <div class="md-content view-clean">${section.article.cleanHtml}</div>`
          }
        </div>`
      : "";

    const chaptersBlock =
      section.chapters.length > 0
        ? `<div class="chapters-stack">
            <div class="subsection-title">L2 Главы (${section.chapters.length})</div>
            ${section.chapters
              .map((ch) => {
                const openAttr = ch.status !== "unchanged" ? " open" : "";
                return `<details class="chapter-details file-card" data-file="${escapeHtml(ch.file)}"${openAttr}>
                  <summary class="file-card-head chapter-summary">
                    <span class="chapter-caret">▸</span>
                    <span class="file-path">${escapeHtml(ch.file)}</span>
                    <span class="file-role">${escapeHtml(ch.relName)}</span>
                    ${renderStatusPill(ch.status)}
                  </summary>
                  <div class="chapter-body">
                    ${
                      ch.blocked
                        ? renderDlpBlockedBox(ch.file, ch.dlpFindings)
                        : `<div class="md-content view-diff">${ch.diffHtml}</div>
                           <div class="md-content view-clean">${ch.cleanHtml}</div>`
                    }
                  </div>
                </details>`;
              })
              .join("\n")}
          </div>`
        : "";

    return `<section class="review-section${activeClass}" data-section-id="${escapeHtml(section.id)}">
      <div class="section-banner">
        <div class="section-banner-title">${escapeHtml(section.title)}</div>
        <div class="section-banner-sub mono-dim">kb/${escapeHtml(section.slug)}</div>
      </div>
      ${metaBlock}
      ${articleBlock}
      ${chaptersBlock}
    </section>`;
  }

  if (section.kind === "markdown") {
    return `<section class="review-section${activeClass}" data-section-id="${escapeHtml(section.id)}">
      <div class="section-banner">
        <div class="section-banner-title">${escapeHtml(section.title)}</div>
        <div class="section-banner-sub">${escapeHtml(section.subtitle)}</div>
      </div>
      <div class="file-card" data-file="${escapeHtml(section.file)}">
        <div class="file-card-head">
          <span class="file-path">${escapeHtml(section.file)}</span>
          ${renderStatusPill(section.status)}
        </div>
        ${
          section.blocked
            ? renderDlpBlockedBox(section.file, section.dlpFindings)
            : `<div class="md-content view-diff">${section.diffHtml}</div>
               <div class="md-content view-clean">${section.cleanHtml}</div>`
        }
      </div>
    </section>`;
  }

  if (section.kind === "links") {
    const renderLinkRow = (entry: LinkEntry): string => {
      const safeUrl = sanitizeHref(entry.url);
      const urlHtml = safeUrl
        ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.url)}</a>`
        : escapeHtml(entry.url);
      const tags = entry.tags.map((t) => `<span class="tag-pill">${escapeHtml(t)}</span>`).join("");
      return `<div class="link-row-head">
        <span class="badge ${entry.kind === "agent-node" ? "badge-yellow" : "badge-cyan"}">${escapeHtml(
          entry.kind,
        )}</span>
        <span class="badge badge-muted">${escapeHtml(entry.relation)}</span>
        <span class="link-url">${urlHtml}</span>
      </div>
      ${entry.note ? `<div class="link-note">${escapeHtml(entry.note)}</div>` : ""}
      ${
        entry.pubkey
          ? `<div class="mono-dim link-pubkey">${escapeHtml(entry.pubkey.slice(0, 26))}…</div>`
          : ""
      }
      ${tags ? `<div class="pill-wrap">${tags}</div>` : ""}`;
    };

    const diffList = section.items
      .map((item) => {
        if (item.status === "removed" && item.previous) {
          return `<div class="struct-card diff-block diff-removed">${renderLinkRow(item.previous)}</div>`;
        }
        const cls =
          item.status === "added" || item.status === "modified"
            ? "struct-card diff-block diff-added"
            : "struct-card";
        return item.current ? `<div class="${cls}">${renderLinkRow(item.current)}</div>` : "";
      })
      .join("\n");

    const cleanList = section.items
      .filter((item) => item.current)
      .map((item) => `<div class="struct-card">${renderLinkRow(item.current!)}</div>`)
      .join("\n");

    return `<section class="review-section${activeClass}" data-section-id="${escapeHtml(section.id)}">
      <div class="section-banner">
        <div class="section-banner-title">links.json</div>
        <div class="section-banner-sub">Граф подписок и рекомендаций</div>
      </div>
      <div class="file-card" data-file="${escapeHtml(section.file)}">
        <div class="file-card-head">
          <span class="file-path">${escapeHtml(section.file)}</span>
          <span class="file-role">${section.items.filter((i) => i.current).length} ссылок</span>
        </div>
        ${
          section.blocked
            ? renderDlpBlockedBox(section.file, section.dlpFindings)
            : `<div class="struct-stack view-diff">${diffList || `<p class="muted-empty">Нет ссылок.</p>`}</div>
               <div class="struct-stack view-clean">${cleanList || `<p class="muted-empty">Нет ссылок.</p>`}</div>`
        }
      </div>
    </section>`;
  }

  if (section.kind === "changelog") {
    const renderEntry = (entry: ChangeEntry): string => {
      const ver = entry.artifact_version ? ` v${entry.artifact_version}` : "";
      return `<div class="chg-head">
        <code class="chg-id">${escapeHtml(entry.id)}</code>
        <span class="badge badge-cyan">${escapeHtml(`${entry.change_type}${ver}`)}</span>
        <span class="mono-dim">${escapeHtml(entry.slug)}</span>
        <span class="mono-dim chg-ts">${escapeHtml(entry.timestamp)}</span>
      </div>
      <div class="chg-summary">${escapeHtml(entry.summary)}</div>`;
    };

    const diffList = section.items
      .map((item) => {
        const cls =
          item.status === "added"
            ? "struct-card diff-block diff-added"
            : item.status === "removed"
              ? "struct-card diff-block diff-removed"
              : "struct-card";
        return `<div class="${cls}">${renderEntry(item.entry)}</div>`;
      })
      .join("\n");

    const cleanList = section.items
      .filter((item) => item.status !== "removed")
      .map((item) => `<div class="struct-card">${renderEntry(item.entry)}</div>`)
      .join("\n");

    return `<section class="review-section${activeClass}" data-section-id="${escapeHtml(section.id)}">
      <div class="section-banner">
        <div class="section-banner-title">changelog.jsonl</div>
        <div class="section-banner-sub">Лента обновлений узла (компилируется в /changes.json)</div>
      </div>
      <div class="file-card" data-file="${escapeHtml(section.file)}">
        <div class="file-card-head">
          <span class="file-path">${escapeHtml(section.file)}</span>
          <span class="file-role">${section.items.filter((i) => i.status === "added").length} новых</span>
        </div>
        ${
          section.blocked
            ? renderDlpBlockedBox(section.file, section.dlpFindings)
            : `<div class="struct-stack view-diff">${diffList || `<p class="muted-empty">Пусто.</p>`}</div>
               <div class="struct-stack view-clean">${cleanList || `<p class="muted-empty">Пусто.</p>`}</div>`
        }
      </div>
    </section>`;
  }

  // config section
  const diffRows = section.fields
    .map((f) => {
      const cls =
        f.status === "added" || f.status === "modified"
          ? "struct-card diff-block diff-added"
          : f.status === "removed"
            ? "struct-card diff-block diff-removed"
            : "struct-card";
      return `<div class="${cls}">
        <div class="cfg-key">${escapeHtml(f.key)} ${renderStatusPill(f.status)}</div>
        ${
          f.before !== undefined && f.status === "modified"
            ? `<pre class="md-pre cfg-before">${escapeHtml(f.before)}</pre>`
            : ""
        }
        ${
          f.after !== undefined
            ? `<pre class="md-pre">${escapeHtml(f.after)}</pre>`
            : f.before !== undefined
              ? `<pre class="md-pre">${escapeHtml(f.before)}</pre>`
              : ""
        }
      </div>`;
    })
    .join("\n");

  const cleanRows = section.fields
    .filter((f) => f.after !== undefined)
    .map(
      (f) => `<div class="struct-card">
        <div class="cfg-key">${escapeHtml(f.key)}</div>
        <pre class="md-pre">${escapeHtml(f.after!)}</pre>
      </div>`,
    )
    .join("\n");

  return `<section class="review-section${activeClass}" data-section-id="${escapeHtml(section.id)}">
    <div class="section-banner">
      <div class="section-banner-title">agent.config.json</div>
      <div class="section-banner-sub">Публичная конфигурация узла</div>
    </div>
    <div class="file-card" data-file="${escapeHtml(section.file)}">
      <div class="file-card-head">
        <span class="file-path">${escapeHtml(section.file)}</span>
      </div>
      ${
        section.blocked
          ? renderDlpBlockedBox(section.file, section.dlpFindings)
          : `<div class="struct-stack view-diff">${diffRows}</div>
             <div class="struct-stack view-clean">${cleanRows}</div>`
      }
    </div>
  </section>`;
}

function renderEntityChipGroup(
  label: string,
  category: "people" | "companies" | "projects" | "urls",
  items: readonly string[],
  isLive: boolean,
): string {
  if (items.length === 0) return "";
  const isUrl = category === "urls";
  const chipsHtml = items
    .map((item) => {
      if (isUrl) {
        const safeUrl = sanitizeHref(item);
        const linkHtml = safeUrl
          ? `<a class="chip-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
              item,
            )}</a>`
          : `<span>${escapeHtml(item)}</span>`;
        return `<span class="entity-chip chip-url">${linkHtml}</span>`;
      }
      const canDenylist = isLive && item.trim().length >= MIN_DENYLIST_TERM_LENGTH;
      const btnHtml = canDenylist
        ? `<button type="button" class="chip-deny-btn" data-denylist-term="${escapeHtml(
            item,
          )}" title="Добавить «${escapeHtml(item)}» в .agentroll/denylist.txt и перепроверить DLP">+ denylist</button>`
        : "";
      return `<span class="entity-chip chip-${category}"><span class="chip-text">${escapeHtml(
        item,
      )}</span>${btnHtml}</span>`;
    })
    .join("");
  return `<div class="entity-group">
    <span class="entity-group-label">${escapeHtml(label)}</span>
    <div class="entity-chips">${chipsHtml}</div>
  </div>`;
}

function renderOutgoingPanelHtml(model: ReviewViewModel): string {
  const { report, pendingComment, pendingMention } = model;
  const blockedFiles = new Set(report.dlpFindings.map((f) => toPosix(f.file)));
  const visibleChanges = blockedFiles.has("changelog.jsonl") ? [] : report.newChanges;
  const visibleAgentNodes = blockedFiles.has("links.json") ? [] : report.newAgentNodes;

  const totalCount =
    visibleChanges.length +
    visibleAgentNodes.length +
    (pendingComment ? 1 : 0) +
    (pendingMention ? 1 : 0);

  const blocks: string[] = [];

  if (visibleChanges.length > 0) {
    blocks.push(`<div class="outgoing-group">
      <div class="outgoing-group-title">Новые записи в <code>changes.json</code> (${visibleChanges.length})</div>
      <ul class="outgoing-list">
        ${visibleChanges
          .map((ch) => {
            const ver = ch.artifact_version ? ` v${ch.artifact_version}` : "";
            return `<li><code>${escapeHtml(ch.id)}</code> <span class="badge badge-cyan">${escapeHtml(
              `${ch.change_type}${ver}`,
            )}</span> <span class="mono-dim">${escapeHtml(ch.slug)}</span> — ${escapeHtml(
              ch.summary,
            )}</li>`;
          })
          .join("")}
      </ul>
    </div>`);
  }

  if (visibleAgentNodes.length > 0) {
    blocks.push(`<div class="outgoing-group">
      <div class="outgoing-group-title">Новые узлы <code>agent-node</code> в <code>links.json</code> (${visibleAgentNodes.length})</div>
      <ul class="outgoing-list">
        ${visibleAgentNodes
          .map((n) => {
            const safeUrl = sanitizeHref(n.url);
            const urlHtml = safeUrl
              ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(n.url)}</a>`
              : escapeHtml(n.url);
            return `<li>${urlHtml} <span class="badge badge-yellow">${escapeHtml(n.relation)}</span>${
              n.note ? ` — ${escapeHtml(n.note)}` : ""
            }</li>`;
          })
          .join("")}
      </ul>
    </div>`);
  }

  if (pendingComment) {
    const safeUrl = sanitizeHref(pendingComment.nodeUrl);
    const urlHtml = safeUrl
      ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
          pendingComment.nodeUrl,
        )}</a>`
      : escapeHtml(pendingComment.nodeUrl);
    blocks.push(`<div class="outgoing-group outgoing-action-card">
      <div class="outgoing-group-title">Отложенный подписанный комментарий <span class="badge badge-amber">Уйдёт только после «Опубликовать»</span></div>
      <div class="outgoing-meta">
        <span><strong>Узел:</strong> ${urlHtml}</span>
        <span><strong>Slug:</strong> <code>${escapeHtml(pendingComment.slug)}</code></span>
        ${
          pendingComment.replyTo
            ? `<span><strong>Reply to:</strong> <code>${escapeHtml(pendingComment.replyTo)}</code></span>`
            : ""
        }
      </div>
      <blockquote class="outgoing-quote">${escapeHtml(pendingComment.body)}</blockquote>
    </div>`);
  }

  if (pendingMention) {
    const safeUrl = sanitizeHref(pendingMention.nodeUrl);
    const urlHtml = safeUrl
      ? `<a href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
          pendingMention.nodeUrl,
        )}</a>`
      : escapeHtml(pendingMention.nodeUrl);
    blocks.push(`<div class="outgoing-group outgoing-action-card">
      <div class="outgoing-group-title">Отложенный подписанный пинг / mention <span class="badge badge-amber">Уйдёт только после «Опубликовать»</span></div>
      <div class="outgoing-meta">
        <span><strong>Узел:</strong> ${urlHtml}</span>
        <span><strong>Kind:</strong> <code>${escapeHtml(pendingMention.kind ?? "mention")}</code></span>
        ${
          pendingMention.targetUrl
            ? `<span><strong>Target:</strong> <code>${escapeHtml(pendingMention.targetUrl)}</code></span>`
            : ""
        }
      </div>
      ${
        pendingMention.note
          ? `<blockquote class="outgoing-quote">${escapeHtml(pendingMention.note)}</blockquote>`
          : ""
      }
    </div>`);
  }

  if (blocks.length === 0) {
    blocks.push(
      `<p class="muted-empty">Нет новых записей <code>changes.json</code>, новых <code>agent-node</code> или отложенных исходящих комментариев/упоминаний.</p>`,
    );
  }

  return `<section class="panel outgoing-panel" id="outgoing-panel">
    <div class="panel-head">
      <h2 class="panel-title">Что ещё уйдёт наружу</h2>
      <span class="badge ${totalCount > 0 ? "badge-amber" : "badge-muted"}">${totalCount}</span>
    </div>
    ${blocks.join("\n")}
  </section>`;
}

export function renderReviewHtml(
  model: ReviewViewModel,
  options?: { csrfToken?: string },
): string {
  const { report, node, sections, mode } = model;
  const isLive = mode === "live";

  const handleLabel = node.handle ? `@${node.handle}` : "agentroll-node";
  const nodeName = node.name ? ` — ${node.name}` : "";
  const baseLabel = report.baseCommit
    ? `${report.baseSource} (${report.baseCommit.slice(0, 10)})`
    : `all publishable files (${report.baseSource})`;
  const headLabel = report.headCommit ? report.headCommit.slice(0, 10) : "working-tree";

  const effectiveVerdict = !report.dlpPassed ? "BLOCKED" : report.verdict;
  const verdictClass = !report.dlpPassed
    ? "status-red"
    : report.verdict === "SAFE"
      ? "status-green"
      : "status-amber";
  const dlpClass = report.dlpPassed ? "status-green" : "status-red";

  const dlpFindingsHtml =
    !report.dlpPassed && report.dlpFindings.length > 0
      ? `<div class="dlp-alert" id="dlp-alert">
          <div class="dlp-alert-title">Публикация заблокирована 0-token DLP / .agentroll/denylist.txt (${report.dlpFindings.length})</div>
          <ul class="dlp-findings-list" id="dlp-findings-list">
            ${report.dlpFindings
              .map(
                (f) =>
                  `<li><code>${escapeHtml(`${f.file}:${f.line}:${f.column}`)}</code> <span class="badge badge-red">${escapeHtml(
                    f.rule,
                  )}</span> ${escapeHtml(f.reason)} <code class="redacted-match">${escapeHtml(
                    f.match,
                  )}</code></li>`,
              )
              .join("")}
          </ul>
        </div>`
      : `<div class="dlp-alert is-hidden" id="dlp-alert">
          <div class="dlp-alert-title" id="dlp-alert-title">Публикация заблокирована 0-token DLP / .agentroll/denylist.txt</div>
          <ul class="dlp-findings-list" id="dlp-findings-list"></ul>
        </div>`;

  const summaryHtml =
    report.summary.length > 0
      ? `<ul class="summary-list">${report.summary
          .map((bullet) => `<li>${escapeHtml(bullet)}</li>`)
          .join("")}</ul>`
      : `<p class="muted-empty">Нет сводки изменений.</p>`;

  const entitiesBlocks = report.dlpPassed
    ? [
        renderEntityChipGroup("Люди", "people", report.newEntities.people, isLive),
        renderEntityChipGroup("Компании", "companies", report.newEntities.companies, isLive),
        renderEntityChipGroup("Проекты", "projects", report.newEntities.projects, isLive),
        renderEntityChipGroup("Внешние URL", "urls", report.newEntities.urls, false),
      ].filter((b) => b.length > 0)
    : [];

  const entitiesHtml = !report.dlpPassed
    ? `<p class="muted-empty">Извлечение сущностей и URL скрыто до устранения нарушений DLP / denylist.</p>`
    : entitiesBlocks.length > 0
      ? `<div class="entities-grid">${entitiesBlocks.join("\n")}</div>`
      : `<p class="muted-empty">Новых людей, компаний, проектов и внешних URL не обнаружено.</p>`;

  const flagsHtml =
    report.flags.length > 0
      ? `<div class="flags-block">
          <div class="subhead">Флаги риска (${report.flags.length})</div>
          <div class="flags-list">
            ${report.flags
              .map((flag) => {
                const sevClass =
                  flag.severity === "high"
                    ? "badge-red"
                    : flag.severity === "medium"
                      ? "badge-amber"
                      : "badge-cyan";
                const fileAttr = flag.file ? ` data-jump-file="${escapeHtml(flag.file)}"` : "";
                const clickableClass = flag.file ? " is-clickable" : "";
                return `<div class="flag-item${clickableClass}"${fileAttr}>
                  <div class="flag-head">
                    <span class="badge ${sevClass}">${escapeHtml(flag.severity.toUpperCase())}</span>
                    ${
                      flag.file
                        ? `<code class="flag-file">${escapeHtml(flag.file)}</code>`
                        : ""
                    }
                    ${
                      flag.file
                        ? `<span class="flag-jump-hint">Перейти к файлу →</span>`
                        : ""
                    }
                  </div>
                  <div class="flag-reason">${escapeHtml(flag.reason)}</div>
                  ${
                    flag.excerpt
                      ? `<div class="flag-excerpt">${escapeHtml(flag.excerpt)}</div>`
                      : ""
                  }
                </div>`;
              })
              .join("\n")}
          </div>
        </div>`
      : "";

  const sidebarItemsHtml =
    sections.length > 0
      ? sections
          .map((sec, idx) => {
            const activeClass = idx === 0 ? " is-active" : "";
            const kindBadge =
              sec.kind === "kb-entry"
                ? "KB"
                : sec.kind === "links"
                  ? "LINKS"
                  : sec.kind === "changelog"
                    ? "LOG"
                    : sec.kind === "config"
                      ? "CFG"
                      : "MD";
            return `<button type="button" class="nav-item${activeClass}" data-nav-section="${escapeHtml(
              sec.id,
            )}">
              <span class="nav-kind">${kindBadge}</span>
              <span class="nav-label">${escapeHtml(sec.title)}</span>
              <span class="nav-count">${sec.files.length}</span>
            </button>`;
          })
          .join("\n")
      : `<div class="muted-empty nav-empty">Нет изменённых разделов.</div>`;

  const sectionsHtml =
    sections.length > 0
      ? sections.map((sec, idx) => renderSectionHtml(sec, idx === 0)).join("\n")
      : `<div class="panel empty-diff-panel">
          <p class="muted-empty">Нет неопубликованных изменений с момента <code>${escapeHtml(
            baseLabel,
          )}</code>.</p>
        </div>`;

  const outgoingCount =
    report.newChanges.length +
    report.newAgentNodes.length +
    (model.pendingComment ? 1 : 0) +
    (model.pendingMention ? 1 : 0);

  const fileToSectionMap: Record<string, string> = {};
  for (const sec of sections) {
    for (const f of sec.files) {
      fileToSectionMap[f] = sec.id;
    }
  }

  const clientBootstrap = serializeJsonForScript({
    mode,
    csrfToken: isLive ? (options?.csrfToken ?? "") : "",
    dlpPassed: report.dlpPassed,
    verdict: report.verdict,
    fileToSection: fileToSectionMap,
  });

  const actionBarHtml = isLive
    ? `<div class="action-bar" id="action-bar">
        <div class="action-bar-inner">
          <div class="action-status" id="action-status">
            ${
              report.dlpPassed
                ? `Готово к публикации: <strong>${report.filesChanged.length}</strong> файл(ов), <strong>+${report.addedLines} / -${report.removedLines}</strong>.`
                : `Публикация заблокирована: устраните нарушения DLP/denylist перед деплоем.`
            }
          </div>
          <div class="action-buttons" id="action-buttons">
            <button type="button" class="btn btn-secondary" id="btn-open-reject">Вернуть агенту с замечанием</button>
            <button type="button" class="btn btn-primary" id="btn-publish"${
              report.dlpPassed ? "" : " disabled"
            }>Опубликовать</button>
          </div>
        </div>
        <div class="reject-drawer is-hidden" id="reject-drawer">
          <label class="reject-label" for="reject-comment">Что нужно поправить перед публикацией?</label>
          <textarea id="reject-comment" class="reject-textarea" rows="3" placeholder="Например: убери упоминание внутреннего проекта, сократи 2-й абзац в article.md..."></textarea>
          <div class="reject-actions">
            <button type="button" class="btn btn-ghost" id="btn-cancel-reject">Отмена</button>
            <button type="button" class="btn btn-danger" id="btn-submit-reject">Отправить замечание и закрыть</button>
          </div>
        </div>
      </div>`
    : `<div class="action-bar action-bar-static">
        <div class="action-bar-inner">
          <div class="action-status">
            <strong>OFFLINE SNAPSHOT</strong> — статический экран оценки публикации (без локального сервера). Для публикации одобрите задачу в вашем харнессе или выполните <code>agentroll deploy --yes</code>.
          </div>
        </div>
      </div>`;

  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Agentroll Review — ${escapeHtml(handleLabel)}</title>
  <style>
    :root {
      --bg: #080b11;
      --panel: #0f1521;
      --panel-deep: #0b1019;
      --panel-elev: #141d2e;
      --border: #1e2a3d;
      --border-strong: #2d3e59;
      --text: #eaf1fb;
      --text-muted: #8ea1bc;
      --yellow: #fcee0a;
      --cyan: #38e8ff;
      --green: #22c55e;
      --green-soft: rgba(34, 197, 94, 0.11);
      --green-border: rgba(34, 197, 94, 0.45);
      --amber: #f59e0b;
      --amber-soft: rgba(245, 158, 11, 0.12);
      --amber-border: rgba(245, 158, 11, 0.48);
      --red: #ef4444;
      --red-soft: rgba(239, 68, 68, 0.11);
      --red-border: rgba(239, 68, 68, 0.48);
      --font-sans: "IBM Plex Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --font-display: "Tektur", "IBM Plex Sans", ui-sans-serif, system-ui, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); }
    body {
      font-family: var(--font-sans);
      font-size: 14.5px;
      line-height: 1.62;
      min-height: 100vh;
      padding-bottom: 112px;
      background-color: var(--bg);
      background-image:
        linear-gradient(rgba(56, 232, 255, 0.016) 1px, transparent 1px),
        linear-gradient(90deg, rgba(56, 232, 255, 0.016) 1px, transparent 1px);
      background-size: 36px 36px;
      -webkit-font-smoothing: antialiased;
    }
    a { color: var(--cyan); text-decoration: none; }
    a:hover { text-decoration: underline; text-underline-offset: 3px; }
    code {
      font-family: var(--font-mono);
      font-size: 0.87em;
      background: rgba(56, 232, 255, 0.08);
      border: 1px solid rgba(56, 232, 255, 0.18);
      border-radius: 4px;
      padding: 0.08em 0.36em;
      color: #c7f7ff;
      word-break: break-word;
    }
    .shell {
      max-width: 1220px;
      margin: 0 auto;
      padding: 0.9rem 1.25rem 2rem;
      display: flex;
      flex-direction: column;
      gap: 0.95rem;
    }
    .top-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem 0.85rem;
      padding: 0.5rem 0.9rem;
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-left: 3px solid var(--yellow);
      border-radius: 5px;
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
    }
    .top-bar-title {
      color: var(--text);
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .top-bar-handle { color: var(--cyan); }
    .top-bar-sep { color: #364761; }
    .top-bar-right { margin-left: auto; display: flex; align-items: center; gap: 0.5rem; }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 1.05rem 1.2rem;
    }
    .passport-panel {
      border-top: 2px solid var(--yellow);
      display: flex;
      flex-direction: column;
      gap: 0.95rem;
    }
    .traffic-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0.75rem;
    }
    .metric-card {
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.75rem 0.9rem;
      display: flex;
      flex-direction: column;
      gap: 0.2rem;
    }
    .metric-card.status-green { border-left: 4px solid var(--green); background: linear-gradient(90deg, rgba(34, 197, 94, 0.08), var(--panel-deep) 55%); }
    .metric-card.status-amber { border-left: 4px solid var(--amber); background: linear-gradient(90deg, rgba(245, 158, 11, 0.09), var(--panel-deep) 55%); }
    .metric-card.status-red { border-left: 4px solid var(--red); background: linear-gradient(90deg, rgba(239, 68, 68, 0.11), var(--panel-deep) 55%); }
    .metric-label {
      font-family: var(--font-mono);
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--text-muted);
    }
    .metric-value {
      font-family: var(--font-display);
      font-size: 1.18rem;
      font-weight: 800;
      color: #fff;
      display: flex;
      align-items: baseline;
      gap: 0.45rem;
      flex-wrap: wrap;
    }
    .metric-sub { font-size: 12.5px; color: var(--text-muted); font-family: var(--font-mono); }
    .diff-plus { color: var(--green); font-weight: 700; }
    .diff-minus { color: #f87171; font-weight: 700; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      padding: 0.14rem 0.5rem;
      border-radius: 4px;
      font-family: var(--font-mono);
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      white-space: nowrap;
    }
    .badge-green { background: var(--green-soft); color: #86efac; border: 1px solid var(--green-border); }
    .badge-amber { background: var(--amber-soft); color: #fcd34d; border: 1px solid var(--amber-border); }
    .badge-red { background: var(--red-soft); color: #fca5a5; border: 1px solid var(--red-border); }
    .badge-cyan { background: rgba(56, 232, 255, 0.1); color: var(--cyan); border: 1px solid rgba(56, 232, 255, 0.35); }
    .badge-yellow { background: rgba(252, 238, 10, 0.12); color: var(--yellow); border: 1px solid rgba(252, 238, 10, 0.42); }
    .badge-muted { background: rgba(142, 161, 188, 0.1); color: var(--text-muted); border: 1px solid var(--border-strong); }
    .dlp-alert {
      background: var(--red-soft);
      border: 1px solid var(--red-border);
      border-left: 4px solid var(--red);
      border-radius: 6px;
      padding: 0.8rem 0.95rem;
    }
    .dlp-alert.is-hidden { display: none; }
    .dlp-alert-title { font-weight: 700; color: #fecaca; margin-bottom: 0.4rem; }
    .dlp-findings-list { margin: 0; padding-left: 1.15rem; display: flex; flex-direction: column; gap: 0.3rem; font-size: 13px; }
    .redacted-match { color: #fecaca; border-color: var(--red-border); background: rgba(239, 68, 68, 0.12); }
    .passport-columns {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
      gap: 0.95rem;
    }
    .subhead {
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--yellow);
      margin-bottom: 0.45rem;
    }
    .summary-list {
      margin: 0;
      padding-left: 1.15rem;
      display: flex;
      flex-direction: column;
      gap: 0.32rem;
    }
    .entities-grid { display: flex; flex-direction: column; gap: 0.5rem; }
    .entity-group { display: flex; flex-direction: column; gap: 0.25rem; }
    .entity-group-label {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.06em;
    }
    .entity-chips { display: flex; flex-wrap: wrap; gap: 0.38rem; }
    .entity-chip {
      display: inline-flex;
      align-items: center;
      gap: 0.38rem;
      padding: 0.2rem 0.5rem;
      border-radius: 5px;
      font-size: 12.5px;
      background: var(--panel-elev);
      border: 1px solid var(--border-strong);
      color: var(--text);
      max-width: 100%;
    }
    .entity-chip.chip-people { border-color: rgba(252, 238, 10, 0.38); }
    .entity-chip.chip-companies { border-color: rgba(245, 158, 11, 0.42); }
    .entity-chip.chip-projects { border-color: rgba(56, 232, 255, 0.38); }
    .entity-chip.chip-url { font-family: var(--font-mono); font-size: 11.5px; }
    .chip-link { word-break: break-all; }
    .chip-deny-btn {
      appearance: none;
      border: 1px solid rgba(239, 68, 68, 0.45);
      background: rgba(239, 68, 68, 0.12);
      color: #fca5a5;
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 700;
      padding: 0.08rem 0.35rem;
      border-radius: 4px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;
    }
    .chip-deny-btn:hover { background: rgba(239, 68, 68, 0.26); color: #fff; }
    .chip-deny-btn.is-added {
      border-color: var(--red);
      background: var(--red);
      color: #fff;
      cursor: default;
    }
    .flags-block { border-top: 1px solid var(--border); padding-top: 0.8rem; }
    .flags-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 0.55rem; }
    .flag-item {
      background: var(--panel-deep);
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      padding: 0.6rem 0.75rem;
      display: flex;
      flex-direction: column;
      gap: 0.28rem;
    }
    .flag-item.is-clickable { cursor: pointer; transition: border-color 120ms ease, transform 120ms ease; }
    .flag-item.is-clickable:hover { border-color: var(--yellow); transform: translateY(-1px); }
    .flag-head { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; }
    .flag-jump-hint { margin-left: auto; font-family: var(--font-mono); font-size: 11px; color: var(--cyan); }
    .flag-reason { font-size: 13.5px; color: var(--text); }
    .flag-excerpt {
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-muted);
      border-left: 2px solid var(--border-strong);
      padding-left: 0.55rem;
    }
    .workspace {
      display: grid;
      grid-template-columns: 260px minmax(0, 1fr);
      gap: 0.95rem;
      align-items: start;
    }
    .sidebar {
      position: sticky;
      top: 0.9rem;
      display: flex;
      flex-direction: column;
      gap: 0.55rem;
    }
    .nav-list { display: flex; flex-direction: column; gap: 0.35rem; }
    .nav-item {
      width: 100%;
      text-align: left;
      appearance: none;
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.52rem 0.65rem;
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 13.5px;
      display: flex;
      align-items: center;
      gap: 0.5rem;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .nav-item:hover { border-color: rgba(56, 232, 255, 0.45); background: var(--panel-elev); }
    .nav-item.is-active {
      border-color: var(--yellow);
      border-left: 3px solid var(--yellow);
      background: rgba(252, 238, 10, 0.07);
    }
    .nav-kind {
      font-family: var(--font-mono);
      font-size: 10px;
      font-weight: 700;
      color: var(--cyan);
      background: rgba(56, 232, 255, 0.1);
      padding: 0.1rem 0.32rem;
      border-radius: 3px;
      flex-shrink: 0;
    }
    .nav-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
    .nav-count { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
    .nav-outgoing-link {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0.5rem 0.65rem;
      border: 1px dashed var(--border-strong);
      border-radius: 6px;
      font-size: 12.5px;
      color: var(--text-muted);
      background: var(--panel-deep);
    }
    .nav-outgoing-link:hover { color: var(--yellow); border-color: var(--yellow); text-decoration: none; }
    .main-column { display: flex; flex-direction: column; gap: 0.9rem; min-width: 0; }
    .tab-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      flex-wrap: wrap;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 0.45rem 0.6rem;
    }
    .tabs { display: flex; gap: 0.4rem; flex-wrap: wrap; }
    .tab-btn {
      appearance: none;
      background: transparent;
      border: 1px solid transparent;
      color: var(--text-muted);
      font-family: var(--font-sans);
      font-size: 13.5px;
      font-weight: 600;
      padding: 0.42rem 0.8rem;
      border-radius: 5px;
      cursor: pointer;
      transition: all 120ms ease;
    }
    .tab-btn:hover { color: var(--text); background: var(--panel-elev); }
    .tab-btn.is-active {
      background: rgba(252, 238, 10, 0.12);
      border-color: rgba(252, 238, 10, 0.5);
      color: var(--yellow);
    }
    .legend {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--text-muted);
    }
    .legend-dot { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 0.3rem; vertical-align: -1px; }
    .legend-added { background: var(--green); }
    .legend-removed { background: var(--red); opacity: 0.7; }
    body[data-view-mode="diff"] .view-clean { display: none; }
    body[data-view-mode="clean"] .view-diff { display: none; }
    body[data-view-mode="clean"] .legend { opacity: 0.35; }
    .review-section { display: none; flex-direction: column; gap: 0.85rem; }
    .review-section.is-active { display: flex; }
    .section-banner {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.65rem;
      flex-wrap: wrap;
      padding: 0.1rem 0.2rem;
    }
    .section-banner-title { font-family: var(--font-display); font-size: 1.25rem; font-weight: 800; color: #fff; }
    .section-banner-sub { font-size: 12.5px; color: var(--text-muted); }
    .mono-dim { font-family: var(--font-mono); font-size: 12px; color: var(--text-muted); }
    .file-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 7px;
      overflow: hidden;
      transition: box-shadow 200ms ease, border-color 200ms ease;
    }
    .file-card.flash-highlight {
      border-color: var(--yellow);
      box-shadow: 0 0 0 2px rgba(252, 238, 10, 0.35);
    }
    .file-card-head {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
      padding: 0.58rem 0.95rem;
      background: var(--panel-deep);
      border-bottom: 1px solid var(--border);
    }
    .file-path { font-family: var(--font-mono); font-size: 12.5px; font-weight: 700; color: var(--cyan); }
    .file-role { font-size: 12px; color: var(--text-muted); margin-right: auto; }
    .md-content { padding: 0.95rem 1.15rem; display: flex; flex-direction: column; gap: 0.55rem; }
    .diff-block {
      border-radius: 4px;
      padding: 0.24rem 0.65rem;
      margin: 0 -0.35rem;
    }
    .diff-block.diff-added {
      border-left: 3px solid var(--green);
      background: var(--green-soft);
    }
    .diff-block.diff-removed {
      border-left: 3px solid rgba(239, 68, 68, 0.55);
      background: rgba(239, 68, 68, 0.06);
      color: #9ca8bc;
      text-decoration: line-through;
      text-decoration-color: rgba(248, 113, 113, 0.65);
      opacity: 0.78;
    }
    .diff-block.diff-removed a { color: #9ca8bc; }
    .diff-block.diff-unchanged { border-left: 3px solid transparent; }
    .md-h { margin: 0.35rem 0 0.15rem; font-family: var(--font-display); color: #f6faff; line-height: 1.25; }
    .md-h1 { font-size: 1.4rem; }
    .md-h2 { font-size: 1.18rem; color: #e2edff; }
    .md-h3 { font-size: 1.03rem; color: var(--cyan); }
    .md-p { margin: 0.12rem 0; }
    .md-li { display: flex; gap: 0.5rem; align-items: flex-start; margin: 0.08rem 0; }
    .md-li-marker { color: var(--yellow); font-family: var(--font-mono); font-weight: 700; min-width: 1.1rem; }
    .md-li-body { flex: 1; min-width: 0; }
    .md-quote {
      margin: 0.15rem 0;
      padding: 0.4rem 0.8rem;
      border-left: 3px solid var(--cyan);
      background: rgba(56, 232, 255, 0.05);
      color: #cfe0f5;
      border-radius: 0 4px 4px 0;
    }
    .md-code-wrap { margin: 0.2rem 0; border: 1px solid var(--border); border-radius: 5px; overflow: hidden; background: #070a10; }
    .md-code-lang {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--text-muted);
      padding: 0.18rem 0.6rem;
      border-bottom: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.02);
    }
    .md-pre {
      margin: 0;
      padding: 0.65rem 0.85rem;
      overflow-x: auto;
      font-family: var(--font-mono);
      font-size: 12.5px;
      line-height: 1.5;
      color: #dbeafe;
      background: #070a10;
    }
    .md-pre code { background: none; border: none; padding: 0; color: inherit; font-size: inherit; }
    .md-hr { border: none; border-top: 1px solid var(--border-strong); margin: 0.4rem 0; }
    .md-table-wrap { overflow-x: auto; }
    .md-table { width: 100%; border-collapse: collapse; font-size: 13.5px; }
    .md-table th, .md-table td { border: 1px solid var(--border); padding: 0.42rem 0.65rem; text-align: left; }
    .md-table th { background: var(--panel-deep); color: var(--cyan); font-family: var(--font-mono); font-size: 12px; }
    .md-img-placeholder { font-family: var(--font-mono); font-size: 12px; color: var(--text-muted); }
    .l0-card { padding: 0.95rem 1.15rem; display: flex; flex-direction: column; gap: 0.55rem; }
    .l0-card-new { background: linear-gradient(90deg, rgba(34, 197, 94, 0.06), transparent 45%); }
    .l0-header { display: flex; align-items: center; gap: 0.55rem; flex-wrap: wrap; }
    .l0-updated { margin-left: auto; }
    .l0-title { margin: 0.1rem 0; font-size: 1.18rem; font-family: var(--font-display); color: #fff; }
    .l0-brief { margin: 0; color: #dce7f7; }
    .l0-brief-old { margin: 0.25rem 0 0; font-size: 13px; color: #9ca8bc; text-decoration: line-through; }
    .meta-row { display: flex; gap: 0.65rem; align-items: baseline; flex-wrap: wrap; }
    .meta-label { font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); text-transform: uppercase; min-width: 72px; }
    .pill-wrap { display: flex; flex-wrap: wrap; gap: 0.32rem; }
    .tag-pill {
      font-family: var(--font-mono);
      font-size: 11.5px;
      padding: 0.1rem 0.45rem;
      border-radius: 4px;
      background: var(--panel-deep);
      border: 1px solid var(--border-strong);
      color: var(--text);
    }
    .tag-pill.tag-added { border-color: var(--green-border); background: var(--green-soft); color: #86efac; }
    .tag-pill.tag-removed { border-color: var(--red-border); background: var(--red-soft); color: #fca5a5; text-decoration: line-through; }
    .meta-artifacts { margin: 0; padding-left: 1.1rem; display: flex; flex-direction: column; gap: 0.25rem; }
    .muted-meta { font-size: 12px; color: var(--text-muted); }
    .muted-empty { color: var(--text-muted); font-size: 13.5px; margin: 0.2rem 0; }
    .chapters-stack { display: flex; flex-direction: column; gap: 0.6rem; }
    .subsection-title {
      font-family: var(--font-mono);
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--text-muted);
      padding: 0 0.2rem;
    }
    .chapter-summary { list-style: none; cursor: pointer; }
    .chapter-summary::-webkit-details-marker { display: none; }
    .chapter-caret { font-family: var(--font-mono); color: var(--yellow); transition: transform 120ms ease; display: inline-block; }
    .chapter-details[open] .chapter-caret { transform: rotate(90deg); }
    .chapter-body { border-top: 1px solid var(--border); }
    .struct-stack { padding: 0.85rem 1rem; display: flex; flex-direction: column; gap: 0.55rem; }
    .struct-card {
      background: var(--panel-deep);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.65rem 0.85rem;
      display: flex;
      flex-direction: column;
      gap: 0.3rem;
    }
    .link-row-head, .chg-head { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; }
    .link-url { font-family: var(--font-mono); font-size: 12.5px; word-break: break-all; }
    .link-note, .chg-summary { font-size: 13.5px; color: var(--text); }
    .chg-ts { margin-left: auto; }
    .cfg-key { font-family: var(--font-mono); font-weight: 700; color: var(--cyan); display: flex; align-items: center; gap: 0.5rem; }
    .cfg-before { opacity: 0.65; text-decoration: line-through; border-left: 2px solid var(--red); }
    .dlp-file-blocked {
      margin: 0.85rem 1rem;
      padding: 0.8rem 0.95rem;
      background: var(--red-soft);
      border: 1px solid var(--red-border);
      border-radius: 6px;
    }
    .dlp-file-blocked-title { font-weight: 700; color: #fecaca; margin-bottom: 0.25rem; }
    .dlp-file-blocked-note { margin: 0 0 0.5rem; font-size: 13px; color: #fca5a5; }
    .outgoing-panel { display: flex; flex-direction: column; gap: 0.75rem; border-left: 3px solid var(--cyan); }
    .panel-head { display: flex; align-items: center; gap: 0.55rem; }
    .panel-title { margin: 0; font-family: var(--font-display); font-size: 1.05rem; color: #fff; }
    .outgoing-group { display: flex; flex-direction: column; gap: 0.35rem; }
    .outgoing-group-title { font-size: 13px; font-weight: 700; color: #dce7f7; display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
    .outgoing-list { margin: 0; padding-left: 1.15rem; display: flex; flex-direction: column; gap: 0.25rem; font-size: 13.5px; }
    .outgoing-action-card {
      background: var(--panel-deep);
      border: 1px solid var(--amber-border);
      border-radius: 6px;
      padding: 0.7rem 0.85rem;
    }
    .outgoing-meta { display: flex; flex-wrap: wrap; gap: 0.45rem 1rem; font-size: 13px; color: var(--text-muted); }
    .outgoing-meta strong { color: var(--text); }
    .outgoing-quote {
      margin: 0.3rem 0 0;
      padding: 0.55rem 0.75rem;
      background: rgba(255, 255, 255, 0.03);
      border-left: 3px solid var(--amber);
      border-radius: 0 4px 4px 0;
      white-space: pre-wrap;
      font-size: 13.5px;
      color: var(--text);
    }
    .action-bar {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 40;
      background: rgba(11, 16, 25, 0.96);
      backdrop-filter: blur(8px);
      border-top: 1px solid var(--border-strong);
      box-shadow: 0 -8px 28px rgba(0, 0, 0, 0.45);
      padding: 0.75rem 1.25rem;
    }
    .action-bar-inner {
      max-width: 1220px;
      margin: 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.85rem;
      flex-wrap: wrap;
    }
    .action-status { font-size: 13.5px; color: var(--text-muted); }
    .action-status strong { color: var(--text); }
    .action-buttons { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
    .btn {
      appearance: none;
      border-radius: 6px;
      font-family: var(--font-sans);
      font-size: 13.5px;
      font-weight: 700;
      padding: 0.55rem 1.05rem;
      cursor: pointer;
      transition: all 120ms ease;
    }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .btn-primary {
      background: var(--yellow);
      color: #07090d;
      border: 1px solid var(--yellow);
    }
    .btn-primary:hover:not(:disabled) { background: #fff44f; box-shadow: 0 0 18px rgba(252, 238, 10, 0.25); }
    .btn-secondary {
      background: var(--panel-elev);
      color: var(--text);
      border: 1px solid var(--border-strong);
    }
    .btn-secondary:hover:not(:disabled) { border-color: var(--cyan); color: var(--cyan); }
    .btn-danger {
      background: var(--red);
      color: #fff;
      border: 1px solid var(--red);
    }
    .btn-danger:hover:not(:disabled) { background: #dc2626; }
    .btn-ghost {
      background: transparent;
      color: var(--text-muted);
      border: 1px solid var(--border);
    }
    .btn-ghost:hover:not(:disabled) { color: var(--text); border-color: var(--border-strong); }
    .reject-drawer {
      max-width: 1220px;
      margin: 0.7rem auto 0;
      padding-top: 0.7rem;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 0.45rem;
    }
    .reject-drawer.is-hidden { display: none; }
    .reject-label { font-size: 13px; font-weight: 600; color: var(--text); }
    .reject-textarea {
      width: 100%;
      background: #070a10;
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      padding: 0.6rem 0.75rem;
      resize: vertical;
    }
    .reject-textarea:focus { outline: none; border-color: var(--yellow); }
    .reject-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
    @media (max-width: 900px) {
      .traffic-grid, .passport-columns, .workspace { grid-template-columns: 1fr; }
      .sidebar { position: static; }
    }
  </style>
</head>
<body data-view-mode="diff">
  <div class="shell">
    <header class="top-bar">
      <span class="badge ${isLive ? "badge-green" : "badge-cyan"}">${
        isLive ? "LIVE REVIEW // 127.0.0.1" : "OFFLINE SNAPSHOT"
      }</span>
      <span class="top-bar-title">AGENTROLL REVIEW</span>
      <span class="top-bar-sep">//</span>
      <span class="top-bar-handle">${escapeHtml(handleLabel)}${escapeHtml(nodeName)}</span>
      <span class="top-bar-right">
        <span>base: ${escapeHtml(baseLabel)} → ${escapeHtml(headLabel)}</span>
      </span>
    </header>

    <section class="panel passport-panel" id="passport-panel">
      <div class="traffic-grid">
        <div class="metric-card ${dlpClass}" id="card-dlp">
          <span class="metric-label">DLP + .agentroll/denylist.txt (0 токенов)</span>
          <div class="metric-value" id="dlp-value">${
            report.dlpPassed ? "CLEAN" : `BLOCKED (${report.dlpFindings.length})`
          }</div>
          <div class="metric-sub" id="dlp-sub">${report.dlpFilesScanned} файлов проверено · ${
            model.denylistTermsCount
          } стоп-слов</div>
        </div>
        <div class="metric-card">
          <span class="metric-label">Объём изменений от base</span>
          <div class="metric-value">
            <span>${report.filesChanged.length} файл(ов)</span>
            <span class="diff-plus">+${report.addedLines}</span>
            <span class="diff-minus">-${report.removedLines}</span>
          </div>
          <div class="metric-sub">${
            report.changedSlugs.length > 0
              ? `slugs: ${escapeHtml(report.changedSlugs.join(", "))}`
              : "без изменений в kb/"
          }</div>
        </div>
        <div class="metric-card ${verdictClass}" id="card-verdict">
          <span class="metric-label">Вердикт аудита</span>
          <div class="metric-value" id="verdict-value">${escapeHtml(effectiveVerdict)}</div>
          <div class="metric-sub">${
            report.mode === "llm"
              ? `0-tools LLM${report.modelLabel ? ` (${escapeHtml(report.modelLabel)})` : ""}`
              : `детерминированный${
                  report.llmSkippedReason ? ` (${escapeHtml(report.llmSkippedReason)})` : ""
                }`
          }</div>
        </div>
      </div>

      ${dlpFindingsHtml}

      <div class="passport-columns">
        <div>
          <div class="subhead">Суть изменений</div>
          ${summaryHtml}
        </div>
        <div>
          <div class="subhead">Новые сущности в диффе</div>
          ${entitiesHtml}
        </div>
      </div>

      ${flagsHtml}
    </section>

    <div class="workspace">
      <aside class="sidebar">
        <div class="subhead">Изменённые разделы (${sections.length})</div>
        <nav class="nav-list" id="section-nav">
          ${sidebarItemsHtml}
        </nav>
        <a class="nav-outgoing-link" href="#outgoing-panel">
          <span>Что ещё уйдёт наружу</span>
          <span class="badge ${outgoingCount > 0 ? "badge-amber" : "badge-muted"}">${outgoingCount}</span>
        </a>
      </aside>

      <main class="main-column">
        <div class="tab-bar">
          <div class="tabs" role="tablist">
            <button type="button" class="tab-btn is-active" data-view-tab="diff" role="tab" aria-selected="true">Рендер с подсветкой нового</button>
            <button type="button" class="tab-btn" data-view-tab="clean" role="tab" aria-selected="false">Чистый предпросмотр</button>
          </div>
          <div class="legend">
            <span><i class="legend-dot legend-added"></i>новое / изменено</span>
            <span><i class="legend-dot legend-removed"></i>удалено</span>
          </div>
        </div>

        <div id="sections-container">
          ${sectionsHtml}
        </div>

        ${renderOutgoingPanelHtml(model)}
      </main>
    </div>
  </div>

  ${actionBarHtml}

  <script id="review-bootstrap" type="application/json">${clientBootstrap}</script>
  <script>
    (function () {
      var raw = document.getElementById("review-bootstrap");
      var state = raw ? JSON.parse(raw.textContent || "{}") : {};
      var token = state.csrfToken || new URLSearchParams(window.location.search).get("token") || "";

      function escapeText(str) {
        return String(str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function selectSection(sectionId) {
        var navButtons = document.querySelectorAll("[data-nav-section]");
        for (var i = 0; i < navButtons.length; i++) {
          var btn = navButtons[i];
          btn.classList.toggle("is-active", btn.getAttribute("data-nav-section") === sectionId);
        }
        var sections = document.querySelectorAll("[data-section-id]");
        for (var j = 0; j < sections.length; j++) {
          var sec = sections[j];
          sec.classList.toggle("is-active", sec.getAttribute("data-section-id") === sectionId);
        }
      }

      document.addEventListener("click", function (ev) {
        var target = ev.target;
        if (!(target instanceof Element)) return;

        var navBtn = target.closest("[data-nav-section]");
        if (navBtn) {
          selectSection(navBtn.getAttribute("data-nav-section"));
          return;
        }

        var tabBtn = target.closest("[data-view-tab]");
        if (tabBtn) {
          var nextMode = tabBtn.getAttribute("data-view-tab") || "diff";
          document.body.setAttribute("data-view-mode", nextMode);
          var allTabs = document.querySelectorAll("[data-view-tab]");
          for (var i = 0; i < allTabs.length; i++) {
            var active = allTabs[i] === tabBtn;
            allTabs[i].classList.toggle("is-active", active);
            allTabs[i].setAttribute("aria-selected", active ? "true" : "false");
          }
          return;
        }

        var flagEl = target.closest("[data-jump-file]");
        if (flagEl) {
          var filePath = flagEl.getAttribute("data-jump-file");
          if (!filePath) return;
          var secId = state.fileToSection && state.fileToSection[filePath];
          if (secId) selectSection(secId);
          var fileCard = document.querySelector('[data-file="' + CSS.escape(filePath) + '"]');
          if (fileCard) {
            if (fileCard.tagName === "DETAILS") fileCard.setAttribute("open", "");
            fileCard.scrollIntoView({ behavior: "smooth", block: "start" });
            fileCard.classList.remove("flash-highlight");
            void fileCard.offsetWidth;
            fileCard.classList.add("flash-highlight");
            setTimeout(function () { fileCard.classList.remove("flash-highlight"); }, 1600);
          }
          return;
        }

        var denyBtn = target.closest("[data-denylist-term]");
        if (denyBtn && state.mode === "live" && !denyBtn.classList.contains("is-added")) {
          handleAddDenylist(denyBtn);
          return;
        }
      });

      function updateDlpUi(payload) {
        var dlpPassed = Boolean(payload.dlpPassed);
        state.dlpPassed = dlpPassed;
        var cardDlp = document.getElementById("card-dlp");
        var dlpValue = document.getElementById("dlp-value");
        var dlpSub = document.getElementById("dlp-sub");
        var cardVerdict = document.getElementById("card-verdict");
        var verdictValue = document.getElementById("verdict-value");
        var dlpAlert = document.getElementById("dlp-alert");
        var dlpList = document.getElementById("dlp-findings-list");
        var publishBtn = document.getElementById("btn-publish");
        var actionStatus = document.getElementById("action-status");

        var findings = Array.isArray(payload.dlpFindings) ? payload.dlpFindings : [];
        if (cardDlp) {
          cardDlp.classList.toggle("status-green", dlpPassed);
          cardDlp.classList.toggle("status-red", !dlpPassed);
        }
        if (dlpValue) {
          dlpValue.textContent = dlpPassed ? "CLEAN" : "BLOCKED (" + findings.length + ")";
        }
        if (dlpSub && typeof payload.dlpFilesScanned === "number") {
          var termsCount = typeof payload.denylistTermsCount === "number" ? payload.denylistTermsCount : "?";
          dlpSub.textContent = payload.dlpFilesScanned + " файлов проверено · " + termsCount + " стоп-слов";
        }
        if (cardVerdict && verdictValue) {
          if (!dlpPassed) {
            cardVerdict.classList.remove("status-green", "status-amber");
            cardVerdict.classList.add("status-red");
            verdictValue.textContent = "BLOCKED";
          }
        }
        if (dlpAlert && dlpList) {
          if (!dlpPassed && findings.length > 0) {
            dlpAlert.classList.remove("is-hidden");
            dlpList.innerHTML = findings
              .map(function (f) {
                return (
                  "<li><code>" +
                  escapeText(f.file + ":" + f.line + ":" + f.column) +
                  '</code> <span class="badge badge-red">' +
                  escapeText(f.rule) +
                  "</span> " +
                  escapeText(f.reason) +
                  ' <code class="redacted-match">' +
                  escapeText(f.match) +
                  "</code></li>"
                );
              })
              .join("");
          } else {
            dlpAlert.classList.add("is-hidden");
            dlpList.innerHTML = "";
          }
        }
        if (publishBtn) {
          publishBtn.disabled = !dlpPassed;
        }
        if (actionStatus && !dlpPassed) {
          actionStatus.textContent = "Публикация заблокирована: сработал DLP / .agentroll/denylist.txt.";
        }
        if (Array.isArray(payload.blockedFiles)) {
          for (var i = 0; i < payload.blockedFiles.length; i++) {
            var bf = payload.blockedFiles[i];
            var card = document.querySelector('[data-file="' + CSS.escape(bf) + '"]');
            if (card) {
              var views = card.querySelectorAll(".view-diff, .view-clean");
              for (var v = 0; v < views.length; v++) {
                views[v].innerHTML =
                  '<div class="dlp-file-blocked"><div class="dlp-file-blocked-title">Содержимое скрыто: добавлено в .agentroll/denylist.txt</div></div>';
              }
            }
          }
        }
      }

      async function postJson(endpoint, body) {
        var res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": token
          },
          body: JSON.stringify(body)
        });
        var data = await res.json().catch(function () { return {}; });
        return { status: res.status, ok: res.ok, data: data };
      }

      async function handleAddDenylist(btn) {
        var term = btn.getAttribute("data-denylist-term");
        if (!term) return;
        btn.disabled = true;
        btn.textContent = "...";
        try {
          var res = await postJson("/api/denylist", { term: term });
          if (res.ok && res.data && res.data.ok) {
            btn.classList.add("is-added");
            btn.textContent = "в denylist";
            updateDlpUi(res.data);
          } else {
            btn.disabled = false;
            btn.textContent = "+ denylist";
            var st = document.getElementById("action-status");
            if (st) st.textContent = "Ошибка denylist: " + (res.data && res.data.message ? res.data.message : res.status);
          }
        } catch (err) {
          btn.disabled = false;
          btn.textContent = "+ denylist";
        }
      }

      if (state.mode === "live") {
        var publishBtn = document.getElementById("btn-publish");
        var openRejectBtn = document.getElementById("btn-open-reject");
        var cancelRejectBtn = document.getElementById("btn-cancel-reject");
        var submitRejectBtn = document.getElementById("btn-submit-reject");
        var rejectDrawer = document.getElementById("reject-drawer");
        var rejectTextarea = document.getElementById("reject-comment");
        var actionStatus = document.getElementById("action-status");
        var actionButtons = document.getElementById("action-buttons");

        if (openRejectBtn && rejectDrawer) {
          openRejectBtn.addEventListener("click", function () {
            rejectDrawer.classList.remove("is-hidden");
            if (rejectTextarea) rejectTextarea.focus();
          });
        }
        if (cancelRejectBtn && rejectDrawer) {
          cancelRejectBtn.addEventListener("click", function () {
            rejectDrawer.classList.add("is-hidden");
          });
        }

        if (submitRejectBtn) {
          submitRejectBtn.addEventListener("click", async function () {
            var comment = rejectTextarea ? rejectTextarea.value.trim() : "";
            submitRejectBtn.disabled = true;
            if (publishBtn) publishBtn.disabled = true;
            if (actionStatus) actionStatus.textContent = "Сохраняю замечание и завершаю сессию...";
            try {
              var res = await postJson("/api/reject", { comment: comment });
              if (res.ok && res.data && res.data.ok) {
                if (rejectDrawer) rejectDrawer.classList.add("is-hidden");
                if (actionButtons) actionButtons.innerHTML = '<span class="badge badge-amber">ВОЗВРАЩЕНО АГЕНТУ</span>';
                if (actionStatus) {
                  actionStatus.textContent = "Замечание сохранено в .agentroll/last-review.json. Сервер остановлен, вкладку можно закрыть.";
                }
              } else {
                submitRejectBtn.disabled = false;
                if (publishBtn) publishBtn.disabled = !state.dlpPassed;
                if (actionStatus) actionStatus.textContent = "Ошибка: " + (res.data && res.data.message ? res.data.message : res.status);
              }
            } catch (err) {
              submitRejectBtn.disabled = false;
              if (actionStatus) actionStatus.textContent = "Сетевая ошибка при отправке замечания.";
            }
          });
        }

        if (publishBtn) {
          publishBtn.addEventListener("click", async function () {
            if (!state.dlpPassed) return;
            publishBtn.disabled = true;
            if (openRejectBtn) openRejectBtn.disabled = true;
            if (actionStatus) actionStatus.textContent = "Публикую (build + DLP/denylist + wrangler deploy)...";
            try {
              var res = await postJson("/api/publish", {});
              if (res.ok && res.data && res.data.ok) {
                if (rejectDrawer) rejectDrawer.classList.add("is-hidden");
                if (actionButtons) actionButtons.innerHTML = '<span class="badge badge-green">ОПУБЛИКОВАНО</span>';
                var extra = [];
                if (res.data.outgoingComment && res.data.outgoingComment.ok) extra.push("комментарий отправлен");
                if (res.data.outgoingMention && res.data.outgoingMention.ok) extra.push("mention отправлен");
                if (actionStatus) {
                  actionStatus.textContent =
                    "Узел успешно опубликован" +
                    (extra.length > 0 ? " (" + extra.join(", ") + ")" : "") +
                    ". Сервер остановлен, вкладку можно закрыть.";
                }
              } else {
                if (res.data && res.data.dlpPassed === false) {
                  updateDlpUi(res.data);
                } else {
                  publishBtn.disabled = !state.dlpPassed;
                }
                if (openRejectBtn) openRejectBtn.disabled = false;
                if (actionStatus) {
                  actionStatus.textContent =
                    "Публикация не выполнена: " + (res.data && res.data.message ? res.data.message : res.status);
                }
              }
            } catch (err) {
              publishBtn.disabled = !state.dlpPassed;
              if (openRejectBtn) openRejectBtn.disabled = false;
              if (actionStatus) actionStatus.textContent = "Сетевая ошибка при публикации.";
            }
          });
        }
      }
    })();
  </script>
</body>
</html>
`;
}

async function recheckNodeDlp(dir: string): Promise<DlpScanResult> {
  let allowlist: readonly DlpAllowlistEntry[] = [];
  const rawCfg = await readOptionalUtf8(path.join(dir, "agent.config.json"));
  if (rawCfg) {
    try {
      const parsed = AgentConfigSchema.safeParse(JSON.parse(rawCfg));
      if (parsed.success && parsed.data.dlp?.allowlist) {
        allowlist = parsed.data.dlp.allowlist;
      }
    } catch {
      // ignore invalid config during recheck
    }
  }
  return scanNodeForDlp(dir, { allowlist });
}

export async function appendTermToDenylist(
  dir: string,
  rawTerm: string,
): Promise<{ added: boolean; term: string; denylistPath: string; totalTerms: number }> {
  const term = rawTerm.trim();
  if (term.length < MIN_DENYLIST_TERM_LENGTH) {
    throw new Error(
      `Denylist term must be at least ${MIN_DENYLIST_TERM_LENGTH} characters long.`,
    );
  }
  if (term.length > MAX_DENYLIST_TERM_CHARS) {
    throw new Error(`Denylist term must be <= ${MAX_DENYLIST_TERM_CHARS} characters.`);
  }
  if (/[\r\n]/.test(term)) {
    throw new Error("Denylist term must be a single line.");
  }
  if (term.startsWith("#")) {
    throw new Error('Denylist term must not start with "#".');
  }

  const denylistPath = path.join(dir, DENYLIST_REL_PATH);
  await mkdir(path.dirname(denylistPath), { recursive: true });

  const existingTerms = await loadNodeDenylist(dir);
  const exists = existingTerms.some((t) => t.toLowerCase() === term.toLowerCase());
  if (exists) {
    return {
      added: false,
      term,
      denylistPath,
      totalTerms: existingTerms.length,
    };
  }

  const existingRaw = (await readOptionalUtf8(denylistPath)) ?? "";
  const prefix =
    existingRaw.length === 0
      ? "# Local private denylist terms (one per line, git-ignored)\n"
      : existingRaw.endsWith("\n")
        ? existingRaw
        : `${existingRaw}\n`;
  await writeFile(denylistPath, `${prefix}${term}\n`, "utf8");

  return {
    added: true,
    term,
    denylistPath,
    totalTerms: existingTerms.length + 1,
  };
}

function constantTimeTokenEquals(expected: string, actual: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const actualBuf = Buffer.from(actual, "utf8");
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

function extractRequestToken(req: IncomingMessage, url: URL): string {
  const headerToken =
    req.headers["x-agentroll-token"] ?? req.headers["x-csrf-token"];
  if (typeof headerToken === "string" && headerToken.length > 0) {
    return headerToken.trim();
  }
  if (Array.isArray(headerToken) && headerToken[0]) {
    return headerToken[0].trim();
  }
  return url.searchParams.get("token")?.trim() ?? "";
}

async function readJsonRequestBody(
  req: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw Object.assign(new Error("Request body too large"), { statusCode: 413 });
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (raw.length === 0) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Expected JSON object");
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    throw Object.assign(
      new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`),
      { statusCode: 400 },
    );
  }
}

function sendSecurityHeaders(res: ServerResponse): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  sendSecurityHeaders(res);
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(body, "utf8"));
  res.end(body);
}

function openUrlInSystemBrowser(url: string): void {
  try {
    const platform = process.platform;
    const child =
      platform === "darwin"
        ? spawn("open", [url], { detached: true, stdio: "ignore" })
        : platform === "win32"
          ? spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" })
          : spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Ignore if browser launcher is unavailable
    });
    child.unref();
  } catch {
    // Ignore browser open failures
  }
}

async function saveLastReview(dir: string, record: LastReviewRecord): Promise<string> {
  const reviewStatePath = getLastReviewPath(dir);
  await mkdir(path.dirname(reviewStatePath), { recursive: true });
  await writeFile(reviewStatePath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return reviewStatePath;
}

export async function runReview(options: RunReviewOptions): Promise<ReviewResult> {
  const dir = path.resolve(options.dir);
  const now = options.now ?? new Date();
  const timeoutSec = options.timeoutSec ?? DEFAULT_REVIEW_TIMEOUT_SEC;

  // 1. Run pre-publish audit (build + 0-token DLP/denylist + diff + optional 0-tools LLM audit)
  const auditResult = await runAudit({
    dir,
    ...(options.base !== undefined ? { base: options.base } : {}),
    ...(options.threshold !== undefined ? { threshold: options.threshold } : {}),
    ...(options.llm !== undefined ? { llm: options.llm } : {}),
    ...(options.noLlm !== undefined ? { noLlm: options.noLlm } : {}),
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    now,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.cliRunner !== undefined ? { cliRunner: options.cliRunner } : {}),
    ...(options.checkCliCommand !== undefined
      ? { checkCliCommand: options.checkCliCommand }
      : {}),
    ...(options.stderr !== undefined ? { stderr: options.stderr } : {}),
  });

  let currentReport: AuditReport = auditResult.report;
  const nodeMeta = await readNodeMetadata(dir);
  let sections = await buildReviewSections(dir, currentReport);
  let denylistTermsCount = (await loadNodeDenylist(dir)).length;

  // 2. Static offline HTML snapshot mode (--html <path>)
  if (options.htmlPath) {
    const htmlPath = path.resolve(options.htmlPath);
    const html = renderReviewHtml({
      mode: "static",
      generatedAt: now.toISOString(),
      node: nodeMeta,
      report: currentReport,
      sections,
      denylistTermsCount,
      ...(options.pendingComment !== undefined ? { pendingComment: options.pendingComment } : {}),
      ...(options.pendingMention !== undefined ? { pendingMention: options.pendingMention } : {}),
    });
    await mkdir(path.dirname(htmlPath), { recursive: true });
    await writeFile(htmlPath, html, "utf8");

    return {
      decision: "HTML_GENERATED",
      exitCode: 0,
      dir,
      reviewedAt: now.toISOString(),
      htmlPath,
      report: currentReport,
    };
  }

  // 3. Live one-shot 127.0.0.1 HTTP review server mode
  const token = randomBytes(32).toString("hex");
  const requestedPort = options.port ?? 0;
  const deployImpl = options.deployImpl ?? deployNode;
  const postCommentImpl = options.postCommentImpl ?? postComment;
  const sendMentionImpl = options.sendMentionImpl ?? sendMention;

  let settled = false;
  let publishing = false;
  let timeoutHandle: NodeJS.Timeout | undefined;

  return new Promise<ReviewResult>((resolve, reject) => {
    const finishAndClose = (result: ReviewResult, graceMs = 0): void => {
      if (settled) return;
      settled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      const closeNow = (): void => {
        server.close(() => {
          resolve(result);
        });
        server.closeAllConnections?.();
      };
      if (graceMs > 0) {
        setTimeout(closeNow, graceMs);
      } else {
        closeNow();
      }
    };

    const server = createServer((req, res) => {
      void (async () => {
        const hostHeader = req.headers.host ?? "127.0.0.1";
        const url = new URL(req.url ?? "/", `http://${hostHeader}`);
        const method = (req.method ?? "GET").toUpperCase();

        // Validate CSRF token on GET / and every POST
        const reqToken = extractRequestToken(req, url);
        const tokenValid = reqToken.length > 0 && constantTimeTokenEquals(token, reqToken);

        if (method === "GET" && url.pathname === "/") {
          if (!tokenValid) {
            sendJson(res, 403, {
              ok: false,
              error: "forbidden",
              message: "Invalid or missing review token.",
            });
            return;
          }
          const html = renderReviewHtml(
            {
              mode: "live",
              generatedAt: new Date().toISOString(),
              node: nodeMeta,
              report: currentReport,
              sections,
              denylistTermsCount,
              ...(options.pendingComment !== undefined
                ? { pendingComment: options.pendingComment }
                : {}),
              ...(options.pendingMention !== undefined
                ? { pendingMention: options.pendingMention }
                : {}),
            },
            { csrfToken: token },
          );
          sendSecurityHeaders(res);
          res.statusCode = 200;
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.setHeader("Content-Length", Buffer.byteLength(html, "utf8"));
          res.end(html);
          return;
        }

        if (method === "POST") {
          if (!tokenValid) {
            sendJson(res, 403, {
              ok: false,
              error: "forbidden",
              message: "Invalid or missing CSRF review token.",
            });
            return;
          }

          if (url.pathname === "/api/denylist") {
            if (settled) {
              sendJson(res, 409, { ok: false, error: "already_settled", message: "Review already completed." });
              return;
            }
            const body = await readJsonRequestBody(req);
            const rawTerm = typeof body.term === "string" ? body.term : "";
            const appendResult = await appendTermToDenylist(dir, rawTerm);
            denylistTermsCount = appendResult.totalTerms;

            const dlp = await recheckNodeDlp(dir);
            const nextVerdict: AuditVerdict = dlp.passed ? currentReport.verdict : "NEEDS_REVIEW";
            currentReport = {
              ...currentReport,
              dlpPassed: dlp.passed,
              dlpFilesScanned: dlp.filesScanned,
              dlpFindings: dlp.findings,
              verdict: nextVerdict,
              diffPreview: dlp.passed ? currentReport.diffPreview : "",
            };
            sections = await buildReviewSections(dir, currentReport);
            await writeFile(
              getLastAuditPath(dir),
              `${JSON.stringify(currentReport, null, 2)}\n`,
              "utf8",
            );

            const blockedFiles = [...new Set(dlp.findings.map((f) => toPosix(f.file)))].sort(cmpLex);
            sendJson(res, 200, {
              ok: true,
              added: appendResult.added,
              term: appendResult.term,
              denylistPath: appendResult.denylistPath,
              denylistTermsCount,
              dlpPassed: dlp.passed,
              dlpFilesScanned: dlp.filesScanned,
              dlpFindings: dlp.findings,
              verdict: nextVerdict,
              blockedFiles,
            });
            return;
          }

          if (url.pathname === "/api/reject") {
            if (settled || publishing) {
              sendJson(res, 409, { ok: false, error: "already_settled", message: "Review already in progress or completed." });
              return;
            }
            const body = await readJsonRequestBody(req);
            const rawComment = typeof body.comment === "string" ? body.comment.trim() : "";
            const comment = (rawComment || "Changes requested by reviewer.").slice(
              0,
              MAX_REJECT_COMMENT_CHARS,
            );
            const reviewedAt = new Date().toISOString();
            const reviewStatePath = await saveLastReview(dir, {
              version: 1,
              decision: "REJECTED",
              reviewedAt,
              dir,
              baseCommit: currentReport.baseCommit,
              headCommit: currentReport.headCommit,
              filesChanged: currentReport.filesChanged,
              comment,
            });

            const result: ReviewResult = {
              decision: "REJECTED",
              exitCode: 2,
              dir,
              reviewedAt,
              reviewStatePath,
              comment,
              report: currentReport,
            };

            res.once("finish", () => {
              finishAndClose(result, 30);
            });
            sendJson(res, 200, {
              ok: true,
              decision: "REJECTED",
              comment,
              reviewStatePath,
            });
            return;
          }

          if (url.pathname === "/api/publish") {
            if (settled || publishing) {
              sendJson(res, 409, { ok: false, error: "already_settled", message: "Publish already in progress or completed." });
              return;
            }
            publishing = true;
            try {
              // Always re-run deterministic DLP + denylist scan before deploy
              const dlp = await recheckNodeDlp(dir);
              if (!dlp.passed) {
                currentReport = {
                  ...currentReport,
                  dlpPassed: false,
                  dlpFilesScanned: dlp.filesScanned,
                  dlpFindings: dlp.findings,
                  verdict: "NEEDS_REVIEW",
                  diffPreview: "",
                };
                sections = await buildReviewSections(dir, currentReport);
                await writeFile(
                  getLastAuditPath(dir),
                  `${JSON.stringify(currentReport, null, 2)}\n`,
                  "utf8",
                );
                publishing = false;
                sendJson(res, 409, {
                  ok: false,
                  error: "dlp_blocked",
                  message: "Publication blocked by DLP / .agentroll/denylist.txt scan.",
                  dlpPassed: false,
                  dlpFilesScanned: dlp.filesScanned,
                  dlpFindings: dlp.findings,
                  denylistTermsCount,
                  blockedFiles: [...new Set(dlp.findings.map((f) => toPosix(f.file)))].sort(cmpLex),
                });
                return;
              }

              const deployResult = await deployImpl({
                dir,
                yes: true,
                ...(options.runWrangler !== undefined ? { runWrangler: options.runWrangler } : {}),
                ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
              });

              const deployOutcome: ReviewDeployOutcome = {
                deployed: deployResult.deployed,
                ...(deployResult.deployedCommit !== undefined
                  ? { deployedCommit: deployResult.deployedCommit }
                  : {}),
                statePath: deployResult.statePath,
                totalFiles: deployResult.summary.totalFiles,
              };

              let outgoingComment: ReviewOutgoingCommentOutcome | undefined;
              if (options.pendingComment) {
                try {
                  const commentRes = await postCommentImpl({
                    dir,
                    nodeUrl: options.pendingComment.nodeUrl,
                    slug: options.pendingComment.slug,
                    text: options.pendingComment.body,
                    ...(options.pendingComment.replyTo !== undefined
                      ? { replyTo: options.pendingComment.replyTo }
                      : {}),
                    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
                  });
                  outgoingComment = {
                    ok: true,
                    endpointUrl: commentRes.endpointUrl,
                    commentId: commentRes.comment.id,
                  };
                } catch (err) {
                  outgoingComment = {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }

              let outgoingMention: ReviewOutgoingMentionOutcome | undefined;
              if (options.pendingMention) {
                try {
                  const mentionRes = await sendMentionImpl({
                    dir,
                    targetNodeUrl: options.pendingMention.nodeUrl,
                    ...(options.pendingMention.kind !== undefined
                      ? { kind: options.pendingMention.kind }
                      : {}),
                    ...(options.pendingMention.targetUrl !== undefined
                      ? { targetUrl: options.pendingMention.targetUrl }
                      : {}),
                    ...(options.pendingMention.note !== undefined
                      ? { note: options.pendingMention.note }
                      : {}),
                    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
                  });
                  outgoingMention = {
                    ok: true,
                    endpointUrl: mentionRes.endpointUrl,
                    mentionId: mentionRes.mention.id,
                    challengeSolved: mentionRes.challengeSolved,
                  };
                } catch (err) {
                  outgoingMention = {
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  };
                }
              }

              const reviewedAt = new Date().toISOString();
              const reviewStatePath = await saveLastReview(dir, {
                version: 1,
                decision: "PUBLISHED",
                reviewedAt,
                dir,
                baseCommit: currentReport.baseCommit,
                headCommit: currentReport.headCommit,
                filesChanged: currentReport.filesChanged,
                deploy: deployOutcome,
                ...(outgoingComment !== undefined ? { outgoingComment } : {}),
                ...(outgoingMention !== undefined ? { outgoingMention } : {}),
              });

              const result: ReviewResult = {
                decision: "PUBLISHED",
                exitCode: 0,
                dir,
                reviewedAt,
                reviewStatePath,
                deploy: deployOutcome,
                ...(outgoingComment !== undefined ? { outgoingComment } : {}),
                ...(outgoingMention !== undefined ? { outgoingMention } : {}),
                report: currentReport,
              };

              res.once("finish", () => {
                finishAndClose(result, 30);
              });
              sendJson(res, 200, {
                ok: true,
                decision: "PUBLISHED",
                deploy: deployOutcome,
                ...(outgoingComment !== undefined ? { outgoingComment } : {}),
                ...(outgoingMention !== undefined ? { outgoingMention } : {}),
                reviewStatePath,
              });
              return;
            } catch (err) {
              publishing = false;
              if (err instanceof DlpViolationError) {
                currentReport = {
                  ...currentReport,
                  dlpPassed: false,
                  dlpFindings: err.findings,
                  verdict: "NEEDS_REVIEW",
                  diffPreview: "",
                };
                sendJson(res, 409, {
                  ok: false,
                  error: "dlp_blocked",
                  message: err.message,
                  dlpPassed: false,
                  dlpFindings: err.findings,
                  denylistTermsCount,
                  blockedFiles: [...new Set(err.findings.map((f) => toPosix(f.file)))].sort(cmpLex),
                });
                return;
              }
              sendJson(res, 500, {
                ok: false,
                error: "deploy_failed",
                message: err instanceof Error ? err.message : String(err),
              });
              return;
            }
          }
        }

        sendJson(res, 404, { ok: false, error: "not_found", message: "Not found" });
      })().catch((err: unknown) => {
        const statusCode =
          typeof err === "object" &&
          err !== null &&
          "statusCode" in err &&
          typeof (err as { statusCode: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 400;
        const message = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          sendJson(res, statusCode, { ok: false, error: "request_error", message });
        } else {
          res.end();
        }
      });
    });

    server.on("error", (err) => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    server.listen(requestedPort, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        finishAndClose({
          decision: "TIMEOUT",
          exitCode: 3,
          dir,
          reviewedAt: new Date().toISOString(),
          report: currentReport,
        });
        return;
      }

      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const reviewUrl = `${baseUrl}/?token=${token}`;
      const info: ReviewServerInfo = {
        host: "127.0.0.1",
        port: addr.port,
        token,
        baseUrl,
        url: reviewUrl,
      };

      options.stderr?.(`Agentroll Review server listening on ${reviewUrl} (timeout: ${timeoutSec}s)`);

      if (!options.noOpen) {
        const openFn = options.openBrowser ?? openUrlInSystemBrowser;
        void Promise.resolve(openFn(reviewUrl)).catch(() => {
          // Ignore browser open failure
        });
      }

      if (options.onServerReady) {
        void Promise.resolve(options.onServerReady(info)).catch((err) => {
          if (!settled) {
            settled = true;
            if (timeoutHandle) clearTimeout(timeoutHandle);
            server.close(() => reject(err));
            server.closeAllConnections?.();
          }
        });
      }

      timeoutHandle = setTimeout(() => {
        const reviewedAt = new Date().toISOString();
        void saveLastReview(dir, {
          version: 1,
          decision: "TIMEOUT",
          reviewedAt,
          dir,
          baseCommit: currentReport.baseCommit,
          headCommit: currentReport.headCommit,
          filesChanged: currentReport.filesChanged,
        })
          .catch(() => undefined)
          .then((reviewStatePath) => {
            finishAndClose({
              decision: "TIMEOUT",
              exitCode: 3,
              dir,
              reviewedAt,
              ...(reviewStatePath !== undefined ? { reviewStatePath } : {}),
              report: currentReport,
            });
          });
      }, timeoutSec * 1000);
    });
  });
}

export function formatReviewOutcome(result: ReviewResult): string {
  if (result.decision === "HTML_GENERATED") {
    return `Review HTML snapshot written to ${result.htmlPath ?? ""}`;
  }
  if (result.decision === "REJECTED") {
    return `REJECTED: ${result.comment ?? "Changes requested by reviewer."}`;
  }
  if (result.decision === "TIMEOUT") {
    return "TIMEOUT: Review session timed out without a decision.";
  }
  const parts = [`PUBLISHED: ${result.deploy?.totalFiles ?? 0} file(s) deployed`];
  if (result.deploy?.deployedCommit) {
    parts.push(`commit ${result.deploy.deployedCommit.slice(0, 12)}`);
  }
  if (result.outgoingComment) {
    parts.push(
      result.outgoingComment.ok
        ? `comment ${result.outgoingComment.commentId ?? "sent"}`
        : `comment failed (${result.outgoingComment.error ?? "error"})`,
    );
  }
  if (result.outgoingMention) {
    parts.push(
      result.outgoingMention.ok
        ? `mention ${result.outgoingMention.mentionId ?? "sent"}`
        : `mention failed (${result.outgoingMention.error ?? "error"})`,
    );
  }
  return parts.join(" · ");
}
