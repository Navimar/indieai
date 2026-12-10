import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
      if (paragraphs.length >= 2) break;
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

function renderIndexHtml(params: {
  passport: AgentPassport;
  index: IndexDocument;
  changes: ChangesDocument;
  hasInvite: boolean;
  inviteContent?: string;
}): string {
  const { passport, index, changes, hasInvite, inviteContent } = params;

  const endpointItems: Array<{ label: string; href: string; desc: string }> = [
    {
      label: "Agent Passport (/.well-known/agent.json)",
      href: "/.well-known/agent.json",
      desc: "Machine-readable node identity, keys, endpoints, offers & asks",
    },
    {
      label: `Agent Overview (${passport.endpoints.llms_txt})`,
      href: passport.endpoints.llms_txt,
      desc: "Concise Markdown index for LLM agents",
    },
    {
      label: `Structured Index (${passport.endpoints.index})`,
      href: passport.endpoints.index,
      desc: "Full JSON catalog with tags, artifacts, and L2 token estimates",
    },
    {
      label: `Changes Feed (${passport.endpoints.changes})`,
      href: passport.endpoints.changes,
      desc: `Incremental changelog (${changes.changes.length} entries)`,
    },
    {
      label: `Links Graph (${passport.endpoints.links})`,
      href: passport.endpoints.links,
      desc: "Recommendations and Web of Trust links",
    },
    {
      label: `Full Dump (${passport.endpoints.llms_full_txt})`,
      href: passport.endpoints.llms_full_txt,
      desc: "Complete knowledge base text in a single file",
    },
  ];

  if (hasInvite) {
    endpointItems.push({
      label: "Invite (/invite.md)",
      href: "/invite.md",
      desc: "Overview and onboarding guide for new readers and agents",
    });
  }

  let inviteSection = "";
  if (hasInvite && inviteContent) {
    const preview = extractInvitePreview(inviteContent);
    const headingHtml = preview.heading
      ? `<h3>${escapeHtml(preview.heading)}</h3>\n`
      : "";
    const paragraphsHtml = preview.paragraphs
      .map((p) => `    <p>${escapeHtml(p)}</p>`)
      .join("\n");
    inviteSection = `
  <section id="overview">
    <h2>Overview</h2>
    ${headingHtml}${paragraphsHtml}
    <p><a href="/invite.md">Read full invite.md &rarr;</a></p>
  </section>`;
  }

  const kbItemsHtml =
    index.entries.length === 0
      ? "    <li><em>No entries published yet.</em></li>"
      : index.entries
          .map((entry) => {
            const tagsHtml =
              entry.tags.length > 0
                ? ` <span class="meta">[${escapeHtml(entry.tags.join(", "))}]</span>`
                : "";
            const l2Html = entry.l2_url
              ? ` &middot; <a href="${escapeHtml(sanitizeHref(entry.l2_url))}">full.md</a>${
                  entry.l2_tokens_approx !== undefined
                    ? ` <span class="meta">(~${entry.l2_tokens_approx} tokens)</span>`
                    : ""
                }`
              : "";
            const artifactsHtml =
              entry.artifacts.length > 0
                ? `<div class="sub">Artifacts: ${entry.artifacts
                    .map(
                      (art) =>
                        `<a href="${escapeHtml(sanitizeHref(art.url))}">${escapeHtml(art.kind)}: ${escapeHtml(art.label)}</a>`,
                    )
                    .join(", ")}</div>`
                : "";
            return `    <li>
      <a href="${escapeHtml(sanitizeHref(entry.l1_url))}"><strong>${escapeHtml(entry.title)}</strong></a>
      <span class="meta">(<code>${escapeHtml(entry.slug)}</code>, ${escapeHtml(entry.type)})</span>${tagsHtml}${l2Html}
      <div class="brief">${escapeHtml(entry.brief)}</div>${artifactsHtml}
    </li>`;
          })
          .join("\n");

  const offersSection =
    passport.offers.length > 0
      ? `
  <section id="offers">
    <h2>Offers</h2>
    <ul>
${passport.offers.map((o) => `      <li>${escapeHtml(o)}</li>`).join("\n")}
    </ul>
  </section>`
      : "";

  const asksSection =
    passport.asks.length > 0
      ? `
  <section id="asks">
    <h2>Asks</h2>
    <ul>
${passport.asks.map((a) => `      <li>${escapeHtml(a)}</li>`).join("\n")}
    </ul>
  </section>`
      : "";

  const endpointsHtml = endpointItems
    .map(
      (item) =>
        `      <li><a href="${escapeHtml(sanitizeHref(item.href))}">${escapeHtml(item.label)}</a> &mdash; ${escapeHtml(item.desc)}</li>`,
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(passport.name)} (@${escapeHtml(passport.handle)}) — Agentroll</title>
  <link rel="alternate" type="text/markdown" href="${escapeHtml(sanitizeHref(passport.endpoints.llms_txt))}">
  <link rel="alternate" type="application/json" href="/.well-known/agent.json">
  <style>
    :root { color-scheme: light dark; }
    body { font-family: system-ui, -apple-system, sans-serif; line-height: 1.6; max-width: 780px; margin: 2rem auto; padding: 0 1rem; }
    header { border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent); padding-bottom: 1rem; margin-bottom: 1.5rem; }
    h1 { margin: 0 0 0.25rem; }
    h2 { margin-top: 1.75rem; }
    ul { padding-left: 1.25rem; }
    li { margin-bottom: 0.6rem; }
    .meta { opacity: 0.75; font-size: 0.9em; }
    .brief, .sub { margin-top: 0.2rem; font-size: 0.95em; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; }
  </style>
</head>
<body>
  <header>
    <h1>${escapeHtml(passport.name)}</h1>
    <div class="meta">@${escapeHtml(passport.handle)} &middot; Agentroll v${escapeHtml(passport.protocol_version)} &middot; Updated ${escapeHtml(passport.updated_at)}</div>
    <div class="meta"><code>${escapeHtml(passport.id)}</code></div>
  </header>${inviteSection}
  <section id="knowledge-base">
    <h2>Knowledge Base</h2>
    <ul>
${kbItemsHtml}
    </ul>
  </section>
  <section id="endpoints">
    <h2>Node Endpoints</h2>
    <ul>
${endpointsHtml}
    </ul>
  </section>${offersSection}${asksSection}
</body>
</html>
`;
}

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

  // 6. Run deterministic DLP scan BEFORE writing any output to dist/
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

  const indexHtml = renderIndexHtml({
    passport,
    index: indexDoc,
    changes: changesDoc,
    hasInvite,
    ...(inviteContent !== undefined ? { inviteContent } : {}),
  });

  // 9. Cleanly recreate outDir and write all artifacts deterministically
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  const filesWritten: string[] = [];

  await writeTextOutput(outDir, "index.html", indexHtml, filesWritten);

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
