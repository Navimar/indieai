import { Ed25519IdSchema, HttpUrlSchema, type LinkKind, type LinkRelation } from "@agentroll/protocol";

export const DEFAULT_MAX_SANITIZED_CHARS = 16_000;
const TRUNCATION_SUFFIX = "\n...[truncated]";

// Invisible Unicode ranges:
// 1. Unicode Tags (U+E0000..U+E007F) & Variation Selectors Supplement (U+E0100..U+E01EF)
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;

// 2. BiDi / RTL override, embedding, isolate, and directional marks
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// 3. Zero-width & invisible format/filler characters
const ZERO_WIDTH_RE =
  /[\u00AD\u034F\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200D\u2060-\u2064\uFEFF\uFFA0]/g;

// 4. ASCII & C1 control characters (excluding \t=0x09, \n=0x0A, \r=0x0D)
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

// 5. Unicode line/paragraph separators -> normalized to \n
const LINE_SEP_RE = /[\u2028\u2029]/g;

// Markdown autolinks like <https://example.com> unwrapped before stripping raw HTML tags
const MARKDOWN_AUTOLINK_RE = /<(https?:\/\/[^<>\s]+)>/gi;

// HTML comments (including unclosed trailing comment)
const HTML_COMMENT_RE = /<!--[\s\S]*?(?:-->|$)/g;

// Dangerous HTML elements whose entire body must be stripped
const DANGEROUS_HTML_BLOCK_RE =
  /<(script|style|iframe|object|embed|svg|math|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

// DOCTYPE / CDATA / XML processing instructions
const HTML_DECLARATION_RE = /<!(?:DOCTYPE\b[^>]*|\[CDATA\[[\s\S]*?(?:\]\]>|$))>|<\?[\s\S]*?\?>/gi;

// General HTML opening, closing, or self-closing tags
const HTML_TAG_RE =
  /<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s+(?:"[^"]*"|'[^']*'|[^"'<>])*)?\s*\/?>/g;

// External / data / protocol-relative inline Markdown images: ![alt](https://...)
const EXTERNAL_MD_IMAGE_RE =
  /!\[[^\]]*\]\(\s*<?(?:https?:\/\/|\/\/|data:)[^)\s]*(?:\([^)]*\)[^)\s]*)*>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/gi;

// Reference-style Markdown link/image definition pointing to external/data URL
const EXTERNAL_MD_REF_DEF_RE =
  /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*<?((?:https?:\/\/|\/\/|data:)[^\s>]+)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/gim;

// Reference-style Markdown image invocation: ![alt][ref] or ![alt][]
const REF_MD_IMAGE_RE = /!\[([^\]]*)\]\[([^\]]*)\]/g;

export interface SanitizeStats {
  unicodeTagsRemoved: number;
  bidiCharsRemoved: number;
  zeroWidthCharsRemoved: number;
  controlCharsRemoved: number;
  htmlBlocksRemoved: number;
  htmlTagsRemoved: number;
  externalImagesRemoved: number;
}

export interface SanitizeOptions {
  /** Maximum length of the sanitized output in UTF-16 code units (default: 16000). */
  maxChars?: number;
}

export interface SanitizeTextResult {
  content: string;
  truncated: boolean;
  originalChars: number;
  finalChars: number;
  stats: SanitizeStats;
}

export interface VerifiedSourceMetadata {
  /** Verified canonical URL of the source node or web page. */
  url: string;
  /** Cryptographically verified Ed25519 agent ID (`ed25519:<hex>`) when available. */
  pubkey?: string;
  kind: LinkKind;
  /** Whether identity/source was cryptographically or passport-verified. */
  verified: boolean;
  relation?: LinkRelation;
  hop?: number;
}

export interface SanitizedBlock {
  /** Author/source metadata strictly bound to verified pubkey/URL (never parsed from content). */
  source: VerifiedSourceMetadata;
  content: string;
  truncated: boolean;
  originalChars: number;
  finalChars: number;
  stats: SanitizeStats;
}

function countAndReplace(
  input: string,
  regex: RegExp,
  replacement: string,
): { text: string; count: number } {
  let count = 0;
  const text = input.replace(regex, () => {
    count += 1;
    return replacement;
  });
  return { text, count };
}

function safeSliceCodeUnits(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let end = maxLen;
  // Avoid leaving an unpaired high surrogate at the end
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function stripReferenceStyleExternalImages(text: string): { text: string; count: number } {
  const externalRefLabels = new Set<string>();
  let match: RegExpExecArray | null;
  EXTERNAL_MD_REF_DEF_RE.lastIndex = 0;
  while ((match = EXTERNAL_MD_REF_DEF_RE.exec(text)) !== null) {
    const label = match[1]?.trim().toLowerCase();
    if (label) {
      externalRefLabels.add(label);
    }
  }

  if (externalRefLabels.size === 0) {
    return { text, count: 0 };
  }

  let removed = 0;
  const usedImageLabels = new Set<string>();
  const withoutUsages = text.replace(REF_MD_IMAGE_RE, (full, alt: string, ref: string) => {
    const key = (ref.trim() || alt.trim()).toLowerCase();
    if (externalRefLabels.has(key)) {
      removed += 1;
      usedImageLabels.add(key);
      return "";
    }
    return full;
  });

  if (usedImageLabels.size === 0) {
    return { text: withoutUsages, count: removed };
  }

  // Also strip reference definitions that were used by removed external images
  const cleaned = withoutUsages.replace(EXTERNAL_MD_REF_DEF_RE, (full, label: string) => {
    if (usedImageLabels.has(label.trim().toLowerCase())) {
      return "";
    }
    return full;
  });

  return { text: cleaned, count: removed };
}

/**
 * Deterministic 0-token pre-LLM sanitizer for untrusted external text.
 *
 * 1. Removes invisible Unicode (Unicode Tags U+E0000..U+E007F, BiDi/RTL overrides, zero-width & control chars).
 * 2. Removes external Markdown images `![...](https://...)` (including protocol-relative, data:, and ref-style).
 * 3. Removes HTML comments, dangerous HTML blocks (`<script>`, `<style>`, `<iframe>`, etc.), and raw HTML tags.
 * 4. Hard-truncates output to `maxChars`.
 */
export function sanitizeText(
  input: string,
  options: SanitizeOptions = {},
): SanitizeTextResult {
  const maxChars = options.maxChars ?? DEFAULT_MAX_SANITIZED_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error(`maxChars must be a positive integer, got ${String(maxChars)}`);
  }

  const originalChars = input.length;
  const stats: SanitizeStats = {
    unicodeTagsRemoved: 0,
    bidiCharsRemoved: 0,
    zeroWidthCharsRemoved: 0,
    controlCharsRemoved: 0,
    htmlBlocksRemoved: 0,
    htmlTagsRemoved: 0,
    externalImagesRemoved: 0,
  };

  let text = input.replace(/\r\n?/g, "\n").replace(LINE_SEP_RE, "\n");

  // Step 1: Strip invisible Unicode first so obfuscated tags/URLs are exposed before HTML/Markdown stripping
  {
    const res = countAndReplace(text, UNICODE_TAG_RE, "");
    text = res.text;
    stats.unicodeTagsRemoved = res.count;
  }
  {
    const res = countAndReplace(text, BIDI_CONTROL_RE, "");
    text = res.text;
    stats.bidiCharsRemoved = res.count;
  }
  {
    const res = countAndReplace(text, ZERO_WIDTH_RE, "");
    text = res.text;
    stats.zeroWidthCharsRemoved = res.count;
  }
  {
    const res = countAndReplace(text, CONTROL_CHAR_RE, "");
    text = res.text;
    stats.controlCharsRemoved = res.count;
  }

  // Step 2: Strip external Markdown images (inline + reference-style)
  for (let pass = 0; pass < 4; pass += 1) {
    const res = countAndReplace(text, EXTERNAL_MD_IMAGE_RE, "");
    text = res.text;
    stats.externalImagesRemoved += res.count;
    if (res.count === 0) break;
  }
  {
    const res = stripReferenceStyleExternalImages(text);
    text = res.text;
    stats.externalImagesRemoved += res.count;
  }

  // Step 3: Preserve plain Markdown autolinks (<https://...>) as raw URLs before stripping HTML
  text = text.replace(MARKDOWN_AUTOLINK_RE, "$1");

  // Step 4: Strip HTML comments, dangerous blocks, declarations, and raw HTML tags (iterated against nesting)
  for (let pass = 0; pass < 6; pass += 1) {
    const before = text;

    const cRes = countAndReplace(text, HTML_COMMENT_RE, "");
    text = cRes.text;
    stats.htmlBlocksRemoved += cRes.count;

    const bRes = countAndReplace(text, DANGEROUS_HTML_BLOCK_RE, "");
    text = bRes.text;
    stats.htmlBlocksRemoved += bRes.count;

    const dRes = countAndReplace(text, HTML_DECLARATION_RE, "");
    text = dRes.text;
    stats.htmlTagsRemoved += dRes.count;

    const tRes = countAndReplace(text, HTML_TAG_RE, "");
    text = tRes.text;
    stats.htmlTagsRemoved += tRes.count;

    if (text === before) break;
  }

  // Step 5: Clean up trailing per-line whitespace, excessive blank lines, and outer whitespace
  text = text.replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();

  // Step 6: Hard-limit output size
  let truncated = false;
  if (text.length > maxChars) {
    truncated = true;
    if (maxChars <= TRUNCATION_SUFFIX.length) {
      text = safeSliceCodeUnits(text, maxChars);
    } else {
      const prefix = safeSliceCodeUnits(text, maxChars - TRUNCATION_SUFFIX.length).trimEnd();
      text = `${prefix}${TRUNCATION_SUFFIX}`;
      if (text.length > maxChars) {
        text = safeSliceCodeUnits(text, maxChars);
      }
    }
  }

  return {
    content: text,
    truncated,
    originalChars,
    finalChars: text.length,
    stats,
  };
}

/**
 * Sanitize untrusted external content and bind it strictly to verified source metadata
 * (`pubkey` / `url`). Nothing inside `input` can modify or spoof `source`.
 */
export function sanitizeExternalBlock(
  input: string,
  source: VerifiedSourceMetadata,
  options: SanitizeOptions = {},
): SanitizedBlock {
  const urlCheck = HttpUrlSchema.safeParse(source.url);
  if (!urlCheck.success) {
    throw new Error(
      `Invalid verified source URL "${source.url}": ${urlCheck.error.issues[0]?.message ?? "invalid"}`,
    );
  }

  let verifiedPubkey: string | undefined;
  if (source.pubkey !== undefined) {
    const pkCheck = Ed25519IdSchema.safeParse(source.pubkey);
    if (!pkCheck.success) {
      throw new Error(
        `Invalid verified source pubkey "${source.pubkey}": ${pkCheck.error.issues[0]?.message ?? "invalid"}`,
      );
    }
    verifiedPubkey = pkCheck.data;
  }

  if (source.kind === "agent-node" && source.verified && !verifiedPubkey) {
    throw new Error('Verified "agent-node" source must include a valid Ed25519 pubkey');
  }

  const sanitized = sanitizeText(input, options);

  const boundSource: VerifiedSourceMetadata = {
    url: urlCheck.data,
    kind: source.kind,
    verified: Boolean(source.verified),
    ...(verifiedPubkey !== undefined ? { pubkey: verifiedPubkey } : {}),
    ...(source.relation !== undefined ? { relation: source.relation } : {}),
    ...(source.hop !== undefined ? { hop: source.hop } : {}),
  };

  return {
    source: boundSource,
    content: sanitized.content,
    truncated: sanitized.truncated,
    originalChars: sanitized.originalChars,
    finalChars: sanitized.finalChars,
    stats: sanitized.stats,
  };
}
