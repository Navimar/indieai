import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { DlpAllowlistEntry, DlpAllowlistObject } from "@agentroll/protocol";

export interface DlpFinding {
  rule: string;
  file: string;
  line: number;
  column: number;
  reason: string;
  match: string;
}

export interface DlpScanFileInput {
  file: string;
  content: string;
}

export interface DlpScanOptions {
  allowlist?: readonly DlpAllowlistEntry[];
  denylist?: readonly string[];
}

export const DENYLIST_REL_PATH = ".agentroll/denylist.txt";
export const MIN_DENYLIST_TERM_LENGTH = 3;

export interface DlpScanResult {
  passed: boolean;
  filesScanned: number;
  findings: DlpFinding[];
}

interface RawMatch {
  rule: string;
  reason: string;
  start: number;
  end: number;
  rawMatch: string;
  redact: boolean;
}

interface PatternRule {
  rule: string;
  reason: string;
  regex: RegExp;
  redact: boolean;
  /** Optional filter to reject placeholders or invalid matches. */
  validate?: (match: RegExpExecArray, line: string) => boolean;
}

const PLACEHOLDER_RE =
  /^(?:your[_-]?|my[_-]?|example[_-]?|sample[_-]?|dummy[_-]?|test[_-]?|fake[_-]?|placeholder|changeme|replace[_-]?me|todo|redacted|secret_here|token_here|<[^>]+>|\$\{[^}]+\}|\$[A-Z0-9_]+|x{4,}|\*{4,}|\.{3,})/i;

function isPlaceholderValue(value: string): boolean {
  const trimmed = value.trim().replace(/^["']|["']$/g, "");
  if (trimmed.length === 0) return true;
  if (PLACEHOLDER_RE.test(trimmed)) return true;
  // Repeated single character like "aaaaaaaaaaaa" or "000000000000"
  if (/^(.)\1{7,}$/.test(trimmed)) return true;
  return false;
}

function isValidIpv4Octets(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const n = Number(part);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

function isPrivateIpv4(ip: string): boolean {
  if (!isValidIpv4Octets(ip)) return false;
  const parts = ip.split(".").map(Number);
  const a = parts[0]!;
  const b = parts[1]!;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrecededByVersionPrefix(line: string, index: number): boolean {
  if (index <= 0) return false;
  const prev = line[index - 1];
  return prev === "v" || prev === "V";
}

const PATTERN_RULES: readonly PatternRule[] = [
  {
    rule: "private-key-pem",
    reason: "Private key PEM block detected",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g,
    redact: false,
  },
  {
    rule: "aws-access-key",
    reason: "AWS access key ID detected",
    regex: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/g,
    redact: true,
  },
  {
    rule: "aws-secret-key",
    reason: "AWS secret access key assignment detected",
    regex: /\b(?:aws_secret_access_key|aws_secret_key)\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    rule: "github-token",
    reason: "GitHub personal/OAuth access token detected",
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g,
    redact: true,
  },
  {
    rule: "anthropic-key",
    reason: "Anthropic API key detected",
    regex: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{20,}\b/g,
    redact: true,
  },
  {
    rule: "openai-key",
    reason: "OpenAI API key detected",
    regex: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[0]),
  },
  {
    rule: "cloudflare-token",
    reason: "Cloudflare API token/key detected",
    regex:
      /(?:\b(?:cloudflare|cf)[_-]?(?:api[_-]?)?(?:token|key|secret)\s*[:=]\s*["']?([A-Za-z0-9_-]{16,})["']?|\bcf(?:at|ut|st)_[A-Za-z0-9_-]{20,}\b)/gi,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[1] ?? m[0]),
  },
  {
    rule: "stripe-key",
    reason: "Stripe live secret key detected",
    regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/g,
    redact: true,
  },
  {
    rule: "slack-token",
    reason: "Slack API token detected",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
    redact: true,
  },
  {
    rule: "google-api-key",
    reason: "Google API key detected",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    redact: true,
  },
  {
    rule: "jwt-token",
    reason: "JSON Web Token (JWT) detected",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    redact: true,
  },
  {
    rule: "bearer-token",
    reason: "Authorization Bearer token detected",
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{16,})\b/gi,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    rule: "credential-url",
    reason: "URL with embedded credentials detected",
    regex:
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]{1,64}:([^/\s@]{4,})@[^\s/]+/gi,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[1] ?? ""),
  },
  {
    rule: "env-secret",
    reason: ".env-style secret variable assignment detected",
    regex:
      /^[ \t]*(?:export\s+)?([A-Z][A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASS(?:WORD|WD)?|CREDENTIAL|AUTH|PRIVATE|DSN|DATABASE_URL|WEBHOOK)[A-Z0-9_]*)\s*=\s*["']?([^\s"'#]{6,})["']?/g,
    redact: true,
    validate: (m) => !isPlaceholderValue(m[2] ?? ""),
  },
  {
    rule: "generic-secret",
    reason: "Generic secret/credential assignment detected",
    regex:
      /["']?\b(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret[_-]?key|private[_-]?key|client[_-]?secret|db[_-]?password|password|passwd)\b["']?\s*[:=]\s*["']?([^\s"'`,;]{12,})["']?/gi,
    redact: true,
    validate: (m) => {
      const value = m[1] ?? "";
      if (isPlaceholderValue(value)) return false;
      // Ignore schema/type annotations or prose descriptors
      if (/^(?:string|number|boolean|optional|required|undefined|null|true|false)$/i.test(value)) {
        return false;
      }
      return true;
    },
  },
  {
    rule: "private-ip",
    reason: "Private/internal IP address detected",
    regex:
      /(?<![0-9A-Za-z.])((?:10|127|169|172|192|100)\.\d{1,3}\.\d{1,3}\.\d{1,3})(?![0-9.])/g,
    redact: false,
    validate: (m, line) => {
      const ip = m[1] ?? "";
      if (isPrecededByVersionPrefix(line, m.index)) return false;
      return isPrivateIpv4(ip);
    },
  },
  {
    rule: "private-ip",
    reason: "Private/link-local IPv6 address detected",
    regex: /\b(?:fe80:[0-9a-f:]{2,}|(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]{3,})\b/gi,
    redact: false,
  },
  {
    rule: "local-path",
    reason: "Absolute local filesystem path detected",
    regex:
      /(?<![A-Za-z0-9_.-])(?:\/Users\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]>]*)?|\/home\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]>]*)?|\/root\/[A-Za-z0-9._-]+(?:\/[^\s"'`)\]>]*)?|\/private\/var\/folders\/[^\s"'`)\]>]+|[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+(?:[\\/][^\s"'`)\]>]*)?)/g,
    redact: false,
  },
];

export function calculateShannonEntropy(input: string): number {
  if (input.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of input) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = input.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const URL_SPAN_RE = /\bhttps?:\/\/[^\s"'`<>)\]]+/gi;
const PROTOCOL_PUBKEY_RE = /\b(?:ed25519|x25519):[0-9a-f]{64}\b/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURE_HEX_RE = /^[0-9a-f]+$/i;
const HIGH_ENTROPY_TOKEN_RE = /(?<![A-Za-z0-9+/=_-])([A-Za-z0-9+/=_-]{24,})(?![A-Za-z0-9+/=_-])/g;

function countCharClasses(token: string): number {
  let classes = 0;
  if (/[a-z]/.test(token)) classes += 1;
  if (/[A-Z]/.test(token)) classes += 1;
  if (/[0-9]/.test(token)) classes += 1;
  if (/[+/=_-]/.test(token)) classes += 1;
  return classes;
}

function overlaps(start: number, end: number, spans: ReadonlyArray<{ start: number; end: number }>): boolean {
  for (const span of spans) {
    if (start < span.end && end > span.start) {
      return true;
    }
  }
  return false;
}

function collectSkipSpans(line: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  for (const re of [URL_SPAN_RE, PROTOCOL_PUBKEY_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans;
}

function detectHighEntropyTokens(
  line: string,
  existingSpans: ReadonlyArray<{ start: number; end: number }>,
): RawMatch[] {
  const matches: RawMatch[] = [];
  const skipSpans = [...existingSpans, ...collectSkipSpans(line)];

  HIGH_ENTROPY_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HIGH_ENTROPY_TOKEN_RE.exec(line)) !== null) {
    const token = m[1] ?? "";
    const start = m.index;
    const end = start + token.length;

    if (overlaps(start, end, skipSpans)) continue;
    if (UUID_RE.test(token)) continue;
    if (PURE_HEX_RE.test(token)) continue;
    if (isPlaceholderValue(token)) continue;
    // Skip paths or identifiers like "foo/bar/baz" (already separated) or kebab/snake prose words
    if (/^[a-z]+(?:[-_][a-z0-9]+)+$/i.test(token) && !/[0-9]/.test(token)) continue;
    // Skip file paths starting with "/" just before token
    if (start > 0 && line[start - 1] === "/") continue;

    const hasUpper = /[A-Z]/.test(token);
    const hasLower = /[a-z]/.test(token);
    const hasDigit = /[0-9]/.test(token);
    const classes = countCharClasses(token);

    // Require genuine mixed alphanumeric complexity (lower + upper + digit) OR base64-like >= 3 classes
    if (classes < 3 || !(hasDigit && (hasUpper || hasLower))) continue;

    // Avoid camelCase/PascalCase code identifiers that happen to contain a single digit (e.g. Ed25519)
    const digitCount = (token.match(/[0-9]/g) ?? []).length;
    if (digitCount < 3 && !/[+/=]/.test(token)) continue;

    const entropy = calculateShannonEntropy(token);
    if (entropy >= 4.3) {
      matches.push({
        rule: "high-entropy",
        reason: `High-entropy secret-like string detected (entropy ${entropy.toFixed(2)} bits/char)`,
        start,
        end,
        rawMatch: token,
        redact: true,
      });
    }
  }

  return matches;
}

export function redactMatch(raw: string, shouldRedact: boolean): string {
  if (!shouldRedact) return raw;
  const trimmed = raw.trim();
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 2)}***`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export function redactDenylistMatch(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed[0] === "*") {
    return "[redacted]";
  }
  return `${trimmed[0]}***`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseDenylistContent(raw: string): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    if (trimmed.length < MIN_DENYLIST_TERM_LENGTH) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
  }

  return terms;
}

function normalizeDenylistTerms(terms: readonly string[] | undefined): string[] {
  if (!terms || terms.length === 0) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();

  for (const rawTerm of terms) {
    const trimmed = rawTerm.trim();
    if (trimmed.length < MIN_DENYLIST_TERM_LENGTH || trimmed.startsWith("#")) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }

  return normalized;
}

interface CompiledDenylistRule {
  regex: RegExp;
}

function compileDenylistRules(terms: readonly string[]): CompiledDenylistRule[] {
  const normalized = normalizeDenylistTerms(terms);
  return normalized.map((term) => {
    const escaped = escapeRegExp(term);
    // Short ASCII/alphanumeric words use word boundaries to avoid noisy substring hits
    // (e.g. "nda" must not match "standard" or "calendar").
    if (/^[A-Za-z0-9_]{3,8}$/.test(term)) {
      return { regex: new RegExp(`\\b${escaped}\\b`, "gi") };
    }
    // Single short Cyrillic/Unicode word: anchor word start so inflections still match
    // (e.g. "Иванов" matches "Иванова") while avoiding mid-word noise.
    if (/^\p{L}{3,8}$/u.test(term)) {
      return { regex: new RegExp(`(?<![\\p{L}\\p{N}])${escaped}`, "giu") };
    }
    // Longer words, phrases, domains, emails, and multi-token terms: case-insensitive match.
    return { regex: new RegExp(escaped, "giu") };
  });
}

function detectDenylistMatches(
  line: string,
  rules: readonly CompiledDenylistRule[],
): RawMatch[] {
  if (rules.length === 0) return [];
  const matches: RawMatch[] = [];

  for (const { regex } of rules) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(line)) !== null) {
      const rawMatch = m[0];
      if (rawMatch.length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      matches.push({
        rule: "custom-denylist",
        reason: "Matched local denylist term",
        start: m.index,
        end: m.index + rawMatch.length,
        rawMatch,
        redact: true,
      });
    }
  }

  return matches;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function matchesAllowlistObject(
  entry: DlpAllowlistObject,
  finding: { rule: string; file: string; rawMatch: string; lineText: string },
): boolean {
  if (entry.rule !== undefined && entry.rule !== finding.rule) {
    return false;
  }
  if (entry.path !== undefined) {
    const normalizedRulePath = normalizeRelativePath(entry.path);
    const normalizedFile = normalizeRelativePath(finding.file);
    if (normalizedRulePath.endsWith("/")) {
      if (!normalizedFile.startsWith(normalizedRulePath)) {
        return false;
      }
    } else if (normalizedFile !== normalizedRulePath) {
      return false;
    }
  }
  if (entry.literal !== undefined) {
    if (
      !finding.rawMatch.includes(entry.literal) &&
      !finding.lineText.includes(entry.literal)
    ) {
      return false;
    }
  }
  if (entry.pattern !== undefined) {
    const re = new RegExp(entry.pattern);
    if (!re.test(finding.rawMatch) && !re.test(finding.lineText)) {
      return false;
    }
  }
  return true;
}

function isAllowlisted(
  allowlist: readonly DlpAllowlistEntry[],
  finding: { rule: string; file: string; rawMatch: string; lineText: string },
): boolean {
  for (const entry of allowlist) {
    if (typeof entry === "string") {
      if (
        finding.rawMatch === entry ||
        finding.rawMatch.includes(entry) ||
        finding.lineText.includes(entry)
      ) {
        return true;
      }
    } else if (matchesAllowlistObject(entry, finding)) {
      return true;
    }
  }
  return false;
}

/**
 * Mask the local-only `"dlp"` block inside `agent.config.json` with spaces
 * (preserving exact line breaks) so allowlist literals/patterns do not trigger
 * false positives when scanning `agent.config.json`.
 */
function maskAgentConfigDlpSection(content: string): string {
  const keyMatch = /"dlp"\s*:\s*\{/.exec(content);
  if (!keyMatch) return content;

  const startIdx = keyMatch.index;
  const braceStart = content.indexOf("{", startIdx);
  if (braceStart === -1) return content;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;

  for (let i = braceStart; i < content.length; i += 1) {
    const ch = content[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }

  if (endIdx === -1) return content;

  const maskedSegment = content
    .slice(startIdx, endIdx)
    .replace(/[^\r\n]/g, " ");
  return content.slice(0, startIdx) + maskedSegment + content.slice(endIdx);
}

export function scanContentForDlp(
  file: string,
  content: string,
  options?: DlpScanOptions,
): DlpFinding[] {
  const normalizedFile = normalizeRelativePath(file);
  const allowlist = options?.allowlist ?? [];
  const denylistRules = compileDenylistRules(options?.denylist ?? []);
  const effectiveContent =
    normalizedFile === "agent.config.json"
      ? maskAgentConfigDlpSection(content)
      : content;

  const lines = effectiveContent.split(/\r?\n/);
  const findings: DlpFinding[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx] ?? "";
    if (line.trim().length === 0) continue;

    const lineMatches: RawMatch[] = [];

    for (const rule of PATTERN_RULES) {
      rule.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.regex.exec(line)) !== null) {
        if (rule.validate && !rule.validate(m, line)) {
          continue;
        }
        const rawMatch = m[0];
        if (rawMatch.length === 0) {
          rule.regex.lastIndex += 1;
          continue;
        }
        lineMatches.push({
          rule: rule.rule,
          reason: rule.reason,
          start: m.index,
          end: m.index + rawMatch.length,
          rawMatch,
          redact: rule.redact,
        });
      }
    }

    const entropyMatches = detectHighEntropyTokens(line, lineMatches);
    lineMatches.push(...entropyMatches);

    const denylistMatches = detectDenylistMatches(line, denylistRules);
    lineMatches.push(...denylistMatches);

    // Deterministic order within a line: column ascending, then rule name ascending
    lineMatches.sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0;
    });

    const seenKeys = new Set<string>();
    for (const match of lineMatches) {
      const dedupeKey = `${match.rule}:${match.start}:${match.end}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      if (
        match.rule !== "custom-denylist" &&
        isAllowlisted(allowlist, {
          rule: match.rule,
          file: normalizedFile,
          rawMatch: match.rawMatch,
          lineText: line,
        })
      ) {
        continue;
      }

      findings.push({
        rule: match.rule,
        file: normalizedFile,
        line: lineIdx + 1,
        column: match.start + 1,
        reason: match.reason,
        match:
          match.rule === "custom-denylist"
            ? redactDenylistMatch(match.rawMatch)
            : redactMatch(match.rawMatch, match.redact),
      });
    }
  }

  return findings;
}

export function scanFilesForDlp(
  files: readonly DlpScanFileInput[],
  options?: DlpScanOptions,
): DlpScanResult {
  const sorted = [...files].sort((a, b) => {
    const fa = normalizeRelativePath(a.file);
    const fb = normalizeRelativePath(b.file);
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });

  const findings: DlpFinding[] = [];
  for (const item of sorted) {
    findings.push(...scanContentForDlp(item.file, item.content, options));
  }

  return {
    passed: findings.length === 0,
    filesScanned: sorted.length,
    findings,
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

async function collectKbFiles(nodeDir: string, kbDir: string, out: string[]): Promise<void> {
  const entries = await readdir(kbDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(kbDir, entry.name);
    if (entry.isDirectory()) {
      await collectKbFiles(nodeDir, fullPath, out);
    } else if (entry.isFile()) {
      out.push(normalizeRelativePath(path.relative(nodeDir, fullPath)));
    }
  }
}

export async function collectPublishableNodeFiles(nodeDir: string): Promise<DlpScanFileInput[]> {
  const relPaths: string[] = [];

  for (const rootFile of [
    "agent.config.json",
    "links.json",
    "changelog.jsonl",
    "invite.md",
  ]) {
    if (await fileExists(path.join(nodeDir, rootFile))) {
      relPaths.push(rootFile);
    }
  }

  const kbDir = path.join(nodeDir, "kb");
  if (await dirExists(kbDir)) {
    await collectKbFiles(nodeDir, kbDir, relPaths);
  }

  relPaths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const results: DlpScanFileInput[] = [];
  for (const rel of relPaths) {
    const content = await readFile(path.join(nodeDir, rel), "utf8");
    results.push({ file: rel, content });
  }
  return results;
}

export async function loadNodeDenylist(nodeDir: string): Promise<string[]> {
  const denylistPath = path.join(nodeDir, DENYLIST_REL_PATH);
  if (!(await fileExists(denylistPath))) {
    return [];
  }
  const raw = await readFile(denylistPath, "utf8");
  return parseDenylistContent(raw);
}

export async function scanNodeForDlp(
  nodeDir: string,
  options?: DlpScanOptions,
): Promise<DlpScanResult> {
  const files = await collectPublishableNodeFiles(nodeDir);
  const denylist =
    options?.denylist !== undefined
      ? options.denylist
      : await loadNodeDenylist(nodeDir);
  return scanFilesForDlp(files, {
    ...options,
    denylist,
  });
}

export function formatDlpFindings(findings: readonly DlpFinding[]): string {
  const header = `DLP scan blocked build: found ${findings.length} potential secret/privacy leak${findings.length === 1 ? "" : "s"}:`;
  const lines = findings.map(
    (f) => `  - ${f.file}:${f.line}:${f.column} [${f.rule}] ${f.reason} (${f.match})`,
  );
  return [header, ...lines].join("\n");
}

export class DlpViolationError extends Error {
  readonly findings: DlpFinding[];

  constructor(findings: DlpFinding[]) {
    super(formatDlpFindings(findings));
    this.name = "DlpViolationError";
    this.findings = findings;
  }
}
