import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CommentsEndpointError,
  listLocalComments,
  type SanitizedComment,
} from "./comments.js";
import { formatShortPubkey, runDigest, type DigestResult } from "./digest.js";
import type {
  CliCommandChecker,
  CliReaderRunner,
  DigestItem,
  IsolatedLlmConfig,
  LlmCliOption,
  LlmEffort,
} from "./llm.js";
import {
  getMentionsStatePath,
  listLocalMentions,
  loadMentionsState,
  saveMentionsState,
  type SanitizedMention,
} from "./mentions.js";
import { sanitizeText } from "./sanitizer.js";

export interface CheckOptions {
  dir: string;
  hops?: 1 | 2;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  noLlm?: boolean;
  onlyImportant?: boolean;
  silentIfEmpty?: boolean;
  json?: boolean;
  outPath?: string;
  llmConfig?: IsolatedLlmConfig;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  cliRunner?: CliReaderRunner;
  checkCliCommand?: CliCommandChecker;
  stderr?: (message: string) => void;
  timestamp?: number;
  now?: Date;
}

export interface CheckJsonPayload {
  checkedAt: string;
  digest: DigestItem[];
  mentions: SanitizedMention[];
  comments: SanitizedComment[];
  hasSignal: boolean;
}

export interface CheckResult {
  checkedAt: string;
  digest: DigestItem[];
  digestResult: DigestResult;
  mentions: SanitizedMention[];
  comments: SanitizedComment[];
  hasSignal: boolean;
  warnings: string[];
  /** Text to write to stdout (empty string when `--silent-if-empty` and `!hasSignal`). */
  stdoutText: string;
  markdown: string;
  jsonPayload: CheckJsonPayload;
  outPath?: string;
}

function sanitizeLine(raw: string, maxChars: number): string {
  return sanitizeText(raw, { maxChars }).content.replace(/\s+/g, " ").trim();
}

function sanitizeDigestItem(item: DigestItem): DigestItem {
  const cleanSource = sanitizeLine(item.source, 500) || item.source;
  const cleanHeadline = sanitizeLine(item.headline, 240) || item.headline;
  const cleanHighlights = item.highlights
    .map((h) => sanitizeLine(h, 500))
    .filter((h) => h.length > 0);
  const cleanActionable =
    item.actionable !== undefined ? sanitizeLine(item.actionable, 280) : undefined;
  const cleanSummary =
    item.summary !== undefined ? sanitizeLine(item.summary, 2000) : undefined;
  const cleanLinks = item.links.map((link) => ({
    label: sanitizeLine(link.label, 80) || link.label,
    url: sanitizeLine(link.url, 2048) || link.url,
  }));

  return {
    source: cleanSource,
    relevance: item.relevance,
    headline: cleanHeadline,
    highlights: cleanHighlights.length > 0 ? cleanHighlights : [cleanHeadline],
    ...(cleanActionable !== undefined && cleanActionable.length > 0
      ? { actionable: cleanActionable }
      : {}),
    ...(cleanSummary !== undefined && cleanSummary.length > 0
      ? { summary: cleanSummary }
      : {}),
    links: cleanLinks,
  };
}

function findNewestMention(
  mentions: readonly SanitizedMention[],
): SanitizedMention | undefined {
  let newest: SanitizedMention | undefined;
  let newestMs = -Infinity;
  for (const m of mentions) {
    const ms = Date.parse(m.created_at);
    if (!Number.isNaN(ms) && ms > newestMs) {
      newestMs = ms;
      newest = m;
    }
  }
  return newest ?? mentions[0];
}

export function renderCheckMarkdown(payload: CheckJsonPayload): string {
  const lines: string[] = [];
  lines.push("# Agentroll Check");
  lines.push("");
  lines.push(`- **Checked at:** ${payload.checkedAt}`);
  lines.push(
    `- **Signal:** ${payload.digest.length} digest item(s), ${payload.mentions.length} mention(s), ${payload.comments.length} comment(s)`,
  );
  lines.push("");

  if (!payload.hasSignal) {
    lines.push("_No new signal._");
    lines.push("");
    return lines.join("\n");
  }

  if (payload.comments.length > 0) {
    lines.push("## Incoming Comments");
    lines.push("");
    for (const c of payload.comments) {
      const shortKey = formatShortPubkey(c.author_pubkey);
      const authorLabel = c.author_name ? `${c.author_name} (\`${shortKey}\`)` : `\`${shortKey}\``;
      lines.push(`- **\`${c.slug}\`** — ${authorLabel} (${c.created_at})`);
      if (c.author_url) {
        lines.push(`  - From: ${c.author_url}`);
      }
      lines.push(`  - ${c.body.replace(/\r?\n/g, "\n    ")}`);
    }
    lines.push("");
  }

  if (payload.mentions.length > 0) {
    lines.push("## Incoming Mentions");
    lines.push("");
    for (const m of payload.mentions) {
      const shortKey = formatShortPubkey(m.source_pubkey);
      lines.push(`- **[\`${m.kind}\`] ${m.source_url}** (\`${shortKey}\`, ${m.created_at})`);
      if (m.note) {
        lines.push(`  - Note: ${m.note}`);
      }
      lines.push(`  - Follow: \`agentroll follow ${m.source_url}\``);
    }
    lines.push("");
  }

  if (payload.digest.length > 0) {
    lines.push("## Digest");
    lines.push("");
    for (const item of payload.digest) {
      lines.push(`### [${item.relevance}] ${item.headline}`);
      lines.push(`_Source: ${item.source}_`);
      lines.push("");
      for (const h of item.highlights) {
        lines.push(`- ${h}`);
      }
      if (item.actionable) {
        lines.push(`- **Action:** ${item.actionable}`);
      }
      if (item.links.length > 0) {
        const renderedLinks = item.links.map((l) => `[${l.label}](${l.url})`).join(" · ");
        lines.push(`- Links: ${renderedLinks}`);
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}

/**
 * Unified non-interactive check for scripts and harnesses:
 * 1. Isolated 0-tools `digest` against `taste.md`
 * 2. New incoming `mentions` (0-token sanitizer + `.agentroll/mentions-state.json` cursor)
 * 3. New incoming `comments` (0-token sanitizer + `.agentroll/comments-state.json` cursor, graceful 404 fallback)
 */
export async function runCheck(options: CheckOptions): Promise<CheckResult> {
  const dir = path.resolve(options.dir);
  const now = options.now ?? new Date();
  const checkedAt = now.toISOString();
  const stderr = options.stderr ?? ((msg: string) => console.error(msg));
  const warnings: string[] = [];

  // 1. Run isolated 0-tools digest
  const digestResult = await runDigest({
    dir,
    ...(options.hops !== undefined ? { hops: options.hops } : {}),
    ...(options.cli !== undefined ? { cli: options.cli } : {}),
    ...(options.model !== undefined ? { model: options.model } : {}),
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.noLlm !== undefined ? { noLlm: options.noLlm } : {}),
    ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.cliRunner !== undefined ? { cliRunner: options.cliRunner } : {}),
    ...(options.checkCliCommand !== undefined ? { checkCliCommand: options.checkCliCommand } : {}),
    stderr,
    now,
  });

  const filteredDigestItems = (
    options.onlyImportant
      ? digestResult.items.filter((item) => item.relevance === "high")
      : digestResult.items
  ).map(sanitizeDigestItem);

  // 2. Fetch new incoming mentions with local cursor (.agentroll/mentions-state.json)
  const mentionsStatePath = getMentionsStatePath(dir);
  const prevMentionsState = await loadMentionsState(mentionsStatePath);
  const mentionsResult = await listLocalMentions({
    dir,
    ...(prevMentionsState?.lastSeenCreatedAt !== undefined
      ? { since: prevMentionsState.lastSeenCreatedAt }
      : {}),
    ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  if (mentionsResult.mentions.length > 0) {
    const newest = findNewestMention(mentionsResult.mentions);
    if (newest) {
      const newestMs = Date.parse(newest.created_at);
      const prevMs = prevMentionsState?.lastSeenCreatedAt
        ? Date.parse(prevMentionsState.lastSeenCreatedAt)
        : -Infinity;
      if (!Number.isNaN(newestMs) && newestMs >= prevMs) {
        await saveMentionsState(mentionsStatePath, {
          version: 1,
          lastSeenCreatedAt: new Date(newestMs).toISOString(),
          lastSeenId: newest.id,
          updatedAt: checkedAt,
        });
      }
    }
  }

  // 3. Fetch new incoming comments with local cursor (.agentroll/comments-state.json)
  //    Gracefully degrade if the deployed worker returns 404 for GET /comments.
  let comments: SanitizedComment[] = [];
  try {
    const commentsResult = await listLocalComments({
      dir,
      ...(options.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      now,
    });
    comments = commentsResult.comments;
  } catch (err) {
    if (err instanceof CommentsEndpointError && err.status === 404) {
      const warning =
        "Warning: GET /comments returned 404 (node worker may not support owner comments yet); continuing with digest and mentions.";
      warnings.push(warning);
      stderr(warning);
      comments = [];
    } else {
      throw err;
    }
  }

  const hasSignal =
    filteredDigestItems.length > 0 ||
    mentionsResult.mentions.length > 0 ||
    comments.length > 0;

  const jsonPayload: CheckJsonPayload = {
    checkedAt,
    digest: filteredDigestItems,
    mentions: mentionsResult.mentions,
    comments,
    hasSignal,
  };

  const markdown = renderCheckMarkdown(jsonPayload);
  const jsonText = JSON.stringify(jsonPayload, null, 2);

  let savedOutPath: string | undefined;
  if (options.outPath !== undefined) {
    savedOutPath = path.resolve(options.outPath);
    await mkdir(path.dirname(savedOutPath), { recursive: true });
    await writeFile(savedOutPath, options.json ? `${jsonText}\n` : markdown, "utf8");
  }

  let stdoutText: string;
  if (options.silentIfEmpty && !hasSignal) {
    stdoutText = "";
  } else if (options.json) {
    stdoutText = jsonText;
  } else {
    stdoutText = markdown.trimEnd();
  }

  return {
    checkedAt,
    digest: filteredDigestItems,
    digestResult,
    mentions: mentionsResult.mentions,
    comments,
    hasSignal,
    warnings,
    stdoutText,
    markdown,
    jsonPayload,
    ...(savedOutPath !== undefined ? { outPath: savedOutPath } : {}),
  };
}
