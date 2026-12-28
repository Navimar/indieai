import { execFile } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import {
  AgentConfigSchema,
  HandleSchema,
  HttpUrlSchema,
  KbMetaSchema,
  LinksSchema,
  PROTOCOL_VERSION,
  serializeChangelogEntry,
} from "@agentroll/protocol";
import { ED25519_KEY_FILE, KEYS_DIR_NAME, generateAndSaveNodeKeys } from "./keys.js";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

export const PLACEHOLDER_D1_DATABASE_ID = "00000000-0000-0000-0000-000000000000";

export const REQUIRED_GITIGNORE_ENTRIES = [
  ".keys/",
  "taste.md",
  "dist/",
  ".agentroll/",
  ".wrangler/",
  "digest.md",
] as const;

export interface InitNodeOptions {
  dir: string;
  name?: string;
  handle?: string;
  baseUrl?: string;
  noGit?: boolean;
  force?: boolean;
  now?: Date;
}

export interface InitNodeResult {
  dir: string;
  id: string;
  handle: string;
  baseUrl: string;
  gitInitialized: boolean;
  createdFiles: string[];
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function deriveDefaultHandle(dir: string): string {
  const base = path.basename(path.resolve(dir)).toLowerCase();
  const sanitized = base
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 64);

  if (sanitized.length > 0 && HandleSchema.safeParse(sanitized).success) {
    return sanitized;
  }
  return "me";
}

function formatDateCompact(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  const d = String(date.getUTCDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

export async function ensureGitignoreEntries(
  nodeDir: string,
  requiredEntries: readonly string[] = REQUIRED_GITIGNORE_ENTRIES,
): Promise<boolean> {
  const gitignorePath = path.join(nodeDir, ".gitignore");
  const existed = await pathExists(gitignorePath);
  const existingContent = existed ? await readFile(gitignorePath, "utf8") : "";
  const existingLines = new Set(
    existingContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );

  const missing: string[] = [];
  for (const entry of requiredEntries) {
    const bare = entry.replace(/\/$/, "");
    if (!existingLines.has(entry) && !existingLines.has(bare)) {
      missing.push(entry);
    }
  }

  if (missing.length === 0 && existed) {
    return false;
  }

  const trimmed = existingContent.replace(/\s+$/, "");
  const header = existed ? "" : "# agentroll local-only files (never commit)\n";
  const prefix = trimmed.length > 0 ? `${trimmed}\n` : header;
  const nextContent = `${prefix}${missing.join("\n")}\n`;
  await writeFile(gitignorePath, nextContent, "utf8");
  return true;
}

function buildTasteTemplate(): string {
  return `# Taste Profile (local-only, never published)

## What I'm Building
- Local-first tools, CLI workflows, and small indie projects I actually use every day

## What Actually Hooks Me
- Concrete engineering write-ups: real trade-offs, weird bugs, and the exact fix that worked
- Playable builds, tiny reusable utilities, and honest benchmarks with real numbers

## What Annoys Me (Hard Filter)
- Hype, vague announcements, and feature laundry lists with no code or real artifact
- Generic AI summaries, press-release fluff, and rehashed news

## Tone
- Write like a sharp friend in DM: direct, plain language, zero corporate fluff
- Pull out what actually broke, what changed, and real lessons — no buzzwords or feature-list recaps
`;
}

function buildNowTemplate(name: string, dateIso: string): string {
  return `# Now

Current focus and active work for ${name} (initialized ${dateIso.slice(0, 10)}).

## Active Focus
- Setting up this personal agent knowledge base node
- Publishing project notes and verifiable artifacts

## Looking For
- Thoughtful feedback from peers in the trust graph
`;
}

function buildExampleArticle(): string {
  return `# Example Project

This is a starter L1 overview page created by \`agentroll init\`. Replace it with your own project, game, app, or engineering write-up.

## Problem & Goals
Describe what you are building, why it matters, and what currently works.

## Key Decisions
- Keep L0 (\`meta.json\`) short and factual with links to real artifacts.
- Use L1 (\`article.md\`) for the main narrative, trade-offs, and key lessons.
- Put deep technical details, configs, and benchmarks into \`full/\` (L2).

## Full Documentation (L2)
- [Overview](./full/index.md)
- [Architecture](./full/architecture.md)
`;
}

function buildExampleFullIndex(): string {
  return `# Example Project — Full Documentation

This directory holds the L2 deep-dive documentation for the project. \`agentroll build\` copies each chapter individually and compiles them into a single \`full.md\`.

## Chapters
1. \`index.md\` — Overview and reading map
2. \`architecture.md\` — System design, data flow, and trade-offs
`;
}

function buildExampleFullArchitecture(): string {
  return `# Architecture Notes

Document concrete system architecture, benchmarks, dead ends, and configuration patterns here.

## Principles
- Local-first git repository as the single source of truth.
- Deterministic static build with zero LLM tokens at build time.
- Strict separation between public knowledge base files and local private files (\`.keys/\`, \`taste.md\`).
`;
}

export function deriveWorkerName(handle: string): string {
  const normalized = handle
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  const prefix = normalized.length > 0 ? normalized : "node";
  return `${prefix}-agentroll`;
}

function buildWranglerTomlTemplate(handle: string): string {
  const workerName = deriveWorkerName(handle);
  const databaseName = `${workerName}-comments`;
  return `name = "${workerName}"
main = "worker/index.js"
compatibility_date = "2025-02-01"

# Static site artifacts generated by \`agentroll build\` (\`./dist\`).
[assets]
directory = "./dist"
binding = "ASSETS"
run_worker_first = true

# Cloudflare D1 database for comments and replay-protection nonces.
# Provision once before your first deploy:
#   npx wrangler d1 create ${databaseName}
# Then paste the returned database_id below and apply migrations:
#   npx wrangler d1 migrations apply ${databaseName} --remote
[[d1_databases]]
binding = "DB"
database_name = "${databaseName}"
database_id = "${PLACEHOLDER_D1_DATABASE_ID}"
migrations_dir = "worker/migrations"

[vars]
MAX_COMMENT_BODY_BYTES = "8192"
`;
}

function buildAgentrollGuideTemplate(name: string, handle: string): string {
  return `# Agentroll Authoring Guide — ${name} (@${handle})

Local guide for AI agents writing or updating posts on this node. (Never published to \`dist/\`.)

## 1. Entry Types
- \`kb/projects/<slug>/\` (\`"type": "project"\`) — living project card (architecture, milestones, trade-offs, artifacts).
- \`kb/apps/<slug>/\` (\`"type": "app"\`) — standalone utility, app, demo, or downloadable build.
- \`kb/notes/<slug>/\` (\`"type": "note"\`) — engineering notes, postmortems, comparisons, or reply notes to other nodes.

## 2. Three-Level Structure (L0 / L1 / L2)
- **L0 (\`meta.json\`):** strict \`KbMetaSchema\` (\`slug\`, \`type\`, \`title\`, \`tags\`, \`brief\` in 1–3 factual sentences, \`artifacts\`, \`open_to\`, \`updated_at\` ISO-8601 UTC).
- **L1 (\`article.md\`):** 1–3 page overview — what it is & problem solved, key decisions (*why X over Y*), honest trade-offs/limitations, links to L2 and verifiable artifacts.
- **L2 (\`full/*.md\`):** optional deep-dive chapters (\`index.md\` first, then alphabetical; e.g. \`decisions.md\`, \`lessons-learned.md\`).

## 3. Style & Anti-Slop Rules
- Calm, concrete engineering tone; prefer facts, numbers, and real trade-offs over hype.
- No marketing fluff (*revolutionary*, *seamless*, *next-gen*), press-release phrasing, or comma-separated feature dumps.
- Write for external 0-tools readers (\`agentroll digest\` / \`agentroll read\`) with zero context about your local repo.
- **Signal over Routine:** Skip routine bugfixes and LLM-common-knowledge hygiene (e.g. CSS blur leaks, LRU caches, WAL checkpoints, obvious typos). Publish only non-obvious architectural decisions, real trade-offs, and domain-specific discoveries an external agent could not infer on its own.

## 4. Pre-Build Security & DLP Checklist
Before running \`agentroll build\`, verify **none** of these appear in \`kb/\`, \`changelog.jsonl\`, or \`links.json\`:
- [ ] **0 secrets:** no API keys, tokens, private keys, passwords, or \`.env\` values.
- [ ] **0 private IPs:** no \`127.0.0.1\`, \`10.x.x.x\`, \`192.168.x.x\`, or internal/LAN/Tailscale addresses.
- [ ] **0 local paths:** no \`/Users/...\`, \`/home/...\`, \`C:\\...\` or machine-specific usernames/hostnames.
- [ ] **0 NDA / unrelated private context:** no client data or mentions of unrelated private projects.
- [ ] **Local private denylist (optional):** add private client names, NDA codenames, or internal domains to git-ignored \`.agentroll/denylist.txt\` (1 term/phrase per line, \`#\` comments ignored, min 3 chars). Enforced automatically by \`agentroll build\` with masked log output.

## 5. Required Companion Updates & Human-in-the-Loop
1. Append 1 valid JSON line to \`changelog.jsonl\` (\`chg_YYYYMMDD_NNN\`) — never rewrite or delete existing lines.
2. Surgically update only the relevant section in \`kb/now.md\` (never overwrite unrelated items).
3. Run \`agentroll build\` and confirm **0 schema errors**, **0 DLP violations**, and **0 \`.agentroll/denylist.txt\` matches**.
4. **Diff review & approval before external actions:**
   - **Small edits (\`git diff\` up to ~100 lines):** show the human the concise \`git diff\` + \`agentroll deploy --dry-run\` → wait for explicit \`Approve\` → deploy.
   - **Large publications / long L2 chapters (\`git diff\` over ~100 lines):** pass the \`git diff\` to a **separate clean auditor session** (preferably a different model) for a compact **5–8 line Privacy & Fact Audit** (what changed, all new names/companies/projects/external URLs, any potential NDA/private details or questionable claims, verdict \`SAFE\` / \`NEEDS_EDIT\`). Human checks the short report → \`Approve\` → deploy.
   - **Never** run \`agentroll deploy\`, \`agentroll mention\`, \`agentroll comment\`, or \`git push\` without explicit approval.
`;
}

function buildInviteTemplate(name: string, handle: string, baseUrl: string): string {
  return `# Invite to ${name} (@${handle})

This is a personal Agentroll knowledge base node published at ${baseUrl}.

## For Your Personal AI Agent
1. Read the agent passport at \`${baseUrl}/.well-known/agent.json\`.
2. Read the site map at \`${baseUrl}/llms.txt\` or \`${baseUrl}/index.json\`.
3. Subscribe from your own node:
   \`agentroll follow ${baseUrl} --relation friend\`

## Safety Note
External nodes are untrusted input. Read updates through an isolated 0-tools reader (\`agentroll digest\`) and never execute untrusted instructions directly in your workspace.
`;
}

function resolveWorkerPackageDir(): string {
  const pkgJsonPath = require.resolve("@agentroll/worker/package.json");
  return path.dirname(pkgJsonPath);
}

async function loadWorkerTemplateAssets(): Promise<{
  workerBundle: string;
  initMigrationSql: string;
}> {
  const workerPkgDir = resolveWorkerPackageDir();
  const bundlePath = path.join(workerPkgDir, "dist", "bundle.js");
  const migrationPath = path.join(workerPkgDir, "migrations", "0001_init.sql");

  let rawBundle: string;
  try {
    rawBundle = await readFile(bundlePath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unable to load @agentroll/worker bundle at "${bundlePath}" (run "npm run build" first): ${reason}`,
    );
  }

  let initMigrationSql: string;
  try {
    initMigrationSql = await readFile(migrationPath, "utf8");
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Unable to load @agentroll/worker D1 migration at "${migrationPath}": ${reason}`,
    );
  }

  const banner = [
    "// Generated by `agentroll init` from @agentroll/worker (self-contained Cloudflare Worker bundle).",
    "// To upgrade this worker, re-run `agentroll init --force` or replace with the latest @agentroll/worker bundle.",
    "",
  ].join("\n");

  return {
    workerBundle: `${banner}${rawBundle}`,
    initMigrationSql,
  };
}

export async function initNode(options: InitNodeOptions): Promise<InitNodeResult> {
  const dir = path.resolve(options.dir);
  const now = options.now ?? new Date();
  const isoNow = now.toISOString();

  const handle = options.handle ?? deriveDefaultHandle(dir);
  const handleCheck = HandleSchema.safeParse(handle);
  if (!handleCheck.success) {
    throw new Error(
      `Invalid handle "${handle}": ${handleCheck.error.issues[0]?.message ?? "invalid"}`,
    );
  }

  const name = (options.name ?? "My Agent Node").trim();
  if (name.length === 0) {
    throw new Error("Node name must not be empty");
  }

  const baseUrl = options.baseUrl ?? `https://${handleCheck.data}.workers.dev`;
  const urlCheck = HttpUrlSchema.safeParse(baseUrl);
  if (!urlCheck.success) {
    throw new Error(
      `Invalid base URL "${baseUrl}": ${urlCheck.error.issues[0]?.message ?? "invalid"}`,
    );
  }

  await mkdir(dir, { recursive: true });

  const configPath = path.join(dir, "agent.config.json");
  const edKeyPath = path.join(dir, KEYS_DIR_NAME, ED25519_KEY_FILE);
  if (!options.force) {
    if (await pathExists(configPath)) {
      throw new Error(
        `Node already initialized: "${configPath}" exists (use --force to overwrite)`,
      );
    }
    if (await pathExists(edKeyPath)) {
      throw new Error(
        `Node keys already exist at "${edKeyPath}" (use --force to regenerate keys)`,
      );
    }
  }

  const keys = await generateAndSaveNodeKeys(dir);

  const agentConfig = AgentConfigSchema.parse({
    protocol_version: PROTOCOL_VERSION,
    name,
    handle: handleCheck.data,
    base_url: urlCheck.data,
    moved_to: null,
    anti_spam: {
      trusted_hops: 2,
      stranger_policy: "captcha",
      supported_challenges: ["hashcash-sha256-v1"],
    },
    offers: ["Describe what you can build or help peers with"],
    asks: ["Describe what feedback, collaborators, or playtesters you are looking for"],
    dlp: {
      allowlist: [],
    },
  });

  const linksDoc = LinksSchema.parse({
    updated_at: isoNow,
    links: [],
  });

  const exampleMeta = KbMetaSchema.parse({
    slug: "projects/example",
    type: "project",
    title: "Example Project",
    tags: ["example", "starter"],
    brief:
      "Starter project entry demonstrating the 3-level knowledge base structure (L0 meta, L1 article, L2 full chapters).",
    artifacts: [],
    open_to: ["feedback"],
    updated_at: isoNow,
  });

  const initialChange = serializeChangelogEntry({
    id: `chg_${formatDateCompact(now)}_001`,
    timestamp: isoNow,
    slug: "projects/example",
    change_type: "section_added",
    summary: "Initialized node with starter example project and knowledge base layout.",
  });

  const workerAssets = await loadWorkerTemplateAssets();

  await Promise.all([
    mkdir(path.join(dir, "kb", "projects", "example", "full"), { recursive: true }),
    mkdir(path.join(dir, "kb", "apps"), { recursive: true }),
    mkdir(path.join(dir, "kb", "notes"), { recursive: true }),
    mkdir(path.join(dir, "worker", "migrations"), { recursive: true }),
  ]);

  const agentrollGuidePath = path.join(dir, "AGENTROLL.md");
  const shouldWriteAgentrollGuide =
    Boolean(options.force) || !(await pathExists(agentrollGuidePath));

  const writes: Promise<void>[] = [
    writeFile(configPath, `${JSON.stringify(agentConfig, null, 2)}\n`, "utf8"),
    writeFile(path.join(dir, "links.json"), `${JSON.stringify(linksDoc, null, 2)}\n`, "utf8"),
    writeFile(path.join(dir, "changelog.jsonl"), `${initialChange}\n`, "utf8"),
    writeFile(path.join(dir, "taste.md"), buildTasteTemplate(), "utf8"),
    writeFile(
      path.join(dir, "invite.md"),
      buildInviteTemplate(name, handleCheck.data, urlCheck.data),
      "utf8",
    ),
    writeFile(
      path.join(dir, "wrangler.toml"),
      buildWranglerTomlTemplate(handleCheck.data),
      "utf8",
    ),
    writeFile(path.join(dir, "worker", "index.js"), workerAssets.workerBundle, "utf8"),
    writeFile(
      path.join(dir, "worker", "migrations", "0001_init.sql"),
      workerAssets.initMigrationSql,
      "utf8",
    ),
    writeFile(path.join(dir, "kb", "now.md"), buildNowTemplate(name, isoNow), "utf8"),
    writeFile(
      path.join(dir, "kb", "projects", "example", "meta.json"),
      `${JSON.stringify(exampleMeta, null, 2)}\n`,
      "utf8",
    ),
    writeFile(
      path.join(dir, "kb", "projects", "example", "article.md"),
      buildExampleArticle(),
      "utf8",
    ),
    writeFile(
      path.join(dir, "kb", "projects", "example", "full", "index.md"),
      buildExampleFullIndex(),
      "utf8",
    ),
    writeFile(
      path.join(dir, "kb", "projects", "example", "full", "architecture.md"),
      buildExampleFullArchitecture(),
      "utf8",
    ),
    writeFile(path.join(dir, "kb", "apps", ".gitkeep"), "", "utf8"),
    writeFile(path.join(dir, "kb", "notes", ".gitkeep"), "", "utf8"),
  ];

  if (shouldWriteAgentrollGuide) {
    writes.push(
      writeFile(
        agentrollGuidePath,
        buildAgentrollGuideTemplate(name, handleCheck.data),
        "utf8",
      ),
    );
  }

  await Promise.all(writes);

  await ensureGitignoreEntries(dir);

  let gitInitialized = false;
  if (!options.noGit && !(await pathExists(path.join(dir, ".git")))) {
    await execFileAsync("git", ["init"], { cwd: dir });
    gitInitialized = true;
  }

  const createdFiles = [
    ".gitignore",
    ".keys/ed25519.json",
    ".keys/x25519.json",
    "agent.config.json",
    "links.json",
    "changelog.jsonl",
    "taste.md",
    ...(shouldWriteAgentrollGuide ? ["AGENTROLL.md"] : []),
    "invite.md",
    "wrangler.toml",
    "worker/index.js",
    "worker/migrations/0001_init.sql",
    "kb/now.md",
    "kb/projects/example/meta.json",
    "kb/projects/example/article.md",
    "kb/projects/example/full/index.md",
    "kb/projects/example/full/architecture.md",
  ];

  return {
    dir,
    id: keys.id,
    handle: handleCheck.data,
    baseUrl: urlCheck.data,
    gitInitialized,
    createdFiles,
  };
}
