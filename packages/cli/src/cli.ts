import path from "node:path";
import {
  LinkRelationSchema,
  MentionKindSchema,
  PROTOCOL_VERSION,
  type LinkRelation,
  type MentionKind,
} from "@agentroll/protocol";
import { runAudit } from "./audit.js";
import { buildNode } from "./build.js";
import { runCheck } from "./check.js";
import { postComment } from "./comment.js";
import { listLocalComments } from "./comments.js";
import { deployNode, type DeployOptions } from "./deploy.js";
import { runDigest } from "./digest.js";
import { followUrl } from "./follow.js";
import { initNode } from "./init.js";
import {
  LlmCliOptionSchema,
  LlmEffortSchema,
  type CliCommandChecker,
  type CliReaderRunner,
  type LlmCliOption,
  type LlmEffort,
} from "./llm.js";
import { listLocalMentions, sendMention } from "./mentions.js";
import { runRead } from "./read.js";
import {
  formatReviewOutcome,
  runReview,
  type PendingReviewComment,
  type PendingReviewMention,
  type RunReviewOptions,
} from "./review.js";

export interface CliIo {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
  cwd?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  cliRunner?: CliReaderRunner;
  checkCliCommand?: CliCommandChecker;
  confirmDeploy?: DeployOptions["confirm"];
  confirmMentions?: DeployOptions["confirmMentions"];
  runWrangler?: DeployOptions["runWrangler"];
  deployImpl?: RunReviewOptions["deployImpl"];
  postCommentImpl?: RunReviewOptions["postCommentImpl"];
  sendMentionImpl?: RunReviewOptions["sendMentionImpl"];
  openBrowser?: RunReviewOptions["openBrowser"];
  onReviewReady?: RunReviewOptions["onServerReady"];
}

const HELP_TEXT = `agentroll — Personal Agent Site Kit CLI (protocol v${PROTOCOL_VERSION})

Usage:
  agentroll init [dir] [options]
  agentroll build [dir] [options]
  agentroll audit [dir] [options]
  agentroll review [dir] [options]
  agentroll deploy [dir] [options]
  agentroll follow <url> [options]
  agentroll digest [dir] [options]
  agentroll read <url> [options]
  agentroll comment <node-url> <slug> "<text>" [options]
  agentroll comments [dir] [options]
  agentroll mention <target-node-url> [options]
  agentroll mentions [dir] [options]
  agentroll check [dir] [options]
  agentroll --help | --version

Commands:
  init [dir]      Initialize a standalone agentroll node (kb/, worker/, wrangler.toml, keys, .gitignore, git)
    --dir <path>          Target directory (default: current working directory)
    --name <name>         Display name for the node
    --handle <handle>     Node handle ([a-z0-9_-])
    --base-url <url>      Public base URL (default: https://<handle>.workers.dev)
    --no-git              Skip running "git init"
    --force               Overwrite existing agent.config.json / .keys/

  build [dir]     Validate schemas, run DLP secret scan, and build dist/
    --dir <path>          Node root directory (default: current working directory)
    --out <path>          Output directory (default: <dir>/dist)
    --timestamp <iso>     Override deterministic build timestamp (ISO-8601)

  audit [dir]     Pre-publish audit: build + DLP/denylist, diff from deployedCommit, optional 0-tools LLM audit
    --dir <path>          Node root directory (default: current working directory)
    --base <git-ref>      Base git ref (default: deployedCommit in deploy-state.json, fallback HEAD~1, or all files)
    --threshold <lines>   Diff line threshold to auto-run 0-tools LLM audit (default: 80)
    --llm                 Force isolated 0-tools LLM audit even for small diffs
    --no-llm              Deterministic 0-token audit only (skip LLM)
    --cli <mode>          Subscription 0-tools CLI: auto | agy | claude | codex (env: AGENTROLL_LLM_CLI)
    --model <name>        Override model for HTTP LLM or CLI reader (env: AGENTROLL_LLM_MODEL)
    --effort <level>      Reasoning effort: low | medium | high (default: medium, env: AGENTROLL_LLM_EFFORT)
    --json                Output structured JSON report
    --out <path>          Optional path to save audit report (Markdown card or JSON)

  review [dir]    Editor's Desk pre-publish review UI (one-shot 127.0.0.1 server or offline --html snapshot)
    --dir <path>          Node root directory (default: current working directory)
    --base <git-ref>      Base git ref (default: deployedCommit in deploy-state.json, fallback HEAD~1, or all files)
    --threshold <lines>   Diff line threshold to auto-run 0-tools LLM audit (default: 80)
    --llm                 Force isolated 0-tools LLM audit even for small diffs
    --no-llm              Deterministic 0-token audit only (skip LLM)
    --cli <mode>          Subscription 0-tools CLI: auto | agy | claude | codex (env: AGENTROLL_LLM_CLI)
    --model <name>        Override model for HTTP LLM or CLI reader (env: AGENTROLL_LLM_MODEL)
    --effort <level>      Reasoning effort: low | medium | high (default: medium, env: AGENTROLL_LLM_EFFORT)
    --html <path>         Generate a self-contained offline HTML snapshot and exit 0 (no HTTP server)
    --port <n>            Localhost port for live review server (default: 0 — random free port)
    --no-open             Do not automatically open the review URL in the system browser
    --timeout <sec>       Auto-close live review server after N seconds with exit 3 (default: 1800)
    --json                Print final review decision (PUBLISHED / REJECTED / TIMEOUT) as JSON
    --comment-node <url>  Deferred signed comment target node (sent ONLY after Publish)
    --comment-slug <slug> Deferred signed comment slug
    --comment-body "<t>"  Deferred signed comment text
    --comment-reply-to <id> Optional parent comment ID for deferred comment
    --mention-node <url>  Deferred signed mention target node (sent ONLY after Publish)
    --mention-kind <k>    follow | mention | reply | hello (default: mention)
    --mention-target <u>  Optional specific target URL on the remote node
    --mention-note "<t>"  Optional short note for deferred mention

  deploy [dir]    Build (or verify fresh dist/), show DLP & diff summary, confirm, and run wrangler deploy
    --dir <path>          Node root directory (default: current working directory)
    --out <path>          Output directory (default: <dir>/dist)
    --wrangler-config <p> Path to wrangler.toml (auto-detected if omitted)
    --skip-build          Reuse existing fresh dist/ (still runs DLP scan)
    --dry-run             Show deploy preview summary without running wrangler
    --yes                 Skip interactive [y/N] confirmation (still enforces DLP/denylist; skips auto follow mentions)

  follow <url>    Fetch /.well-known/agent.json (or save as web) and update links.json
    --dir <path>          Node root directory (default: current working directory)
    --tags <a,b>          Comma-separated tags (repeatable)
    --note "<text>"       Optional human note about the source
    --relation <rel>      friend | trusted | follows | recommends | uses | inspired_by

  digest [dir]    Crawl subscriptions, sanitize (0 tokens), run isolated 0-tools reader -> digest.md
    --dir <path>          Node root directory (default: current working directory)
    --since <cursor>      Override starting cursor (id or ISO date)
    --hops <1|2>          Crawl depth across links.json (default: 1)
    --out <path>          Output markdown path (default: <dir>/digest.md)
    --cli <mode>          Subscription 0-tools CLI: auto | agy | claude | codex (env: AGENTROLL_LLM_CLI)
    --model <name>        Override model for HTTP LLM or CLI reader (env: AGENTROLL_LLM_MODEL)
    --effort <level>      Reasoning effort: low | medium | high (default: medium, env: AGENTROLL_LLM_EFFORT)
    --save-reader         Save resolved { cli, model, effort } to .agentroll/reader.json
    --no-llm              Deterministic 0-token digest without LLM or local CLI
    --max-nodes <n>       Maximum nodes/sources to visit (default: 50)
    --max-bytes <n>       Maximum total bytes to download (default: 1048576)

  read <url>      Fetch one external page/article, sanitize (0 tokens), and read via isolated 0-tools reader
    --ask "<question>"    Specific question to answer strictly from the document
    --dir <path>          Node root directory for .agentroll/reader.json & taste.md (default: cwd)
    --cli <mode>          Subscription 0-tools CLI: auto | agy | claude | codex (env: AGENTROLL_LLM_CLI)
    --model <name>        Override model for HTTP LLM or CLI reader (env: AGENTROLL_LLM_MODEL)
    --effort <level>      Reasoning effort: low | medium | high (default: medium, env: AGENTROLL_LLM_EFFORT)
    --no-llm              Output deterministic 0-token sanitized Markdown without LLM
    --max-bytes <n>       Maximum bytes to download (default: 131072)
    --out <path>          Optional path to save Markdown output (default: stdout)

  comment <node-url> <slug> "<text>"
                  Sign with .keys/ed25519.json and POST to /kb/<slug>/comments
    --dir <path>          Node root directory (default: current working directory)
    --reply-to <id>       Optional parent comment ID

  mention <target-node-url>
                  Sign with .keys/ed25519.json and POST /mentions (auto-solves hashcash-sha256-v1)
    --dir <path>          Node root directory (default: current working directory)
    --kind <kind>         follow | mention | reply | hello (default: mention)
    --target-url <url>    Specific target URL on the node (default: <target-node-url>)
    --note "<text>"       Optional short note (max 280 chars)

  mentions [dir]  Fetch owner-only GET /mentions, sanitize (0 tokens), and display for human review
    --dir <path>          Node root directory (default: current working directory)
    --limit <n>           Maximum number of mentions to fetch
    --since <iso>         Only include mentions after ISO-8601 timestamp
    --out <path>          Optional path to save sanitized Markdown report

  comments [dir]  Fetch owner-only GET /comments across all slugs, sanitize (0 tokens), and track cursor
    --dir <path>          Node root directory (default: current working directory)
    --limit <n>           Maximum number of comments to fetch
    --since <iso>         Only include comments after ISO-8601 timestamp
    --all                 Ignore local .agentroll/comments-state.json cursor
    --out <path>          Optional path to save sanitized Markdown report
    --json                Output sanitized JSON

  check [dir]     Unified non-interactive check (digest + new mentions + new comments) for scripts/harnesses
    --dir <path>          Node root directory (default: current working directory)
    --hops <1|2>          Crawl depth across links.json (default: 1)
    --cli <mode>          Subscription 0-tools CLI: auto | agy | claude | codex
    --model <name>        Override model for HTTP LLM or CLI reader
    --effort <level>      Reasoning effort: low | medium | high (default: medium)
    --no-llm              Deterministic 0-token digest without LLM or local CLI
    --only-important      Keep only relevance="high" digest items (always keeps mentions & comments)
    --silent-if-empty     Output 0 bytes to stdout and exit 0 when there is no signal
    --json                Output strict sanitized JSON { checkedAt, digest, mentions, comments, hasSignal }
    --out <path>          Optional path to save report (Markdown or JSON)
`;

function parsePositiveInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for "${flag}": ${raw}`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Value for "${flag}" must be a positive integer, got ${raw}`);
  }
  return value;
}

function parseNonNegativeInt(raw: string, flag: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid integer for "${flag}": ${raw}`);
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Value for "${flag}" must be a non-negative integer, got ${raw}`);
  }
  return value;
}

function parseInitArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  name?: string;
  handle?: string;
  baseUrl?: string;
  noGit: boolean;
  force: boolean;
  help: boolean;
} {
  let dir: string | undefined;
  let name: string | undefined;
  let handle: string | undefined;
  let baseUrl: string | undefined;
  let noGit = false;
  let force = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-git") {
      noGit = true;
    } else if (arg === "--force") {
      force = true;
    } else if (arg === "--dir" || arg === "--name" || arg === "--handle" || arg === "--base-url") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--name") name = value;
      else if (arg === "--handle") handle = value;
      else if (arg === "--base-url") baseUrl = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll init": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll init": ${arg}`);
    }
  }

  return {
    dir: dir ?? defaultCwd,
    ...(name !== undefined ? { name } : {}),
    ...(handle !== undefined ? { handle } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    noGit,
    force,
    help,
  };
}

function parseBuildArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  outDir?: string;
  timestamp?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let outDir: string | undefined;
  let timestamp: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--dir" || arg === "--out" || arg === "--timestamp") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outDir = value;
      else if (arg === "--timestamp") timestamp = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll build": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll build": ${arg}`);
    }
  }

  return {
    dir: dir ?? defaultCwd,
    ...(outDir !== undefined ? { outDir } : {}),
    ...(timestamp !== undefined ? { timestamp } : {}),
    help,
  };
}

function parseFollowArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  url?: string;
  tags: string[];
  note?: string;
  relation?: LinkRelation;
  help: boolean;
} {
  let dir: string | undefined;
  let url: string | undefined;
  const tags: string[] = [];
  let note: string | undefined;
  let relation: LinkRelation | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--dir" || arg === "--tags" || arg === "--tag" || arg === "--relation") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--tags" || arg === "--tag") tags.push(value);
      else if (arg === "--relation") {
        const parsed = LinkRelationSchema.safeParse(value);
        if (!parsed.success) {
          throw new Error(`Invalid value for "--relation": ${value}`);
        }
        relation = parsed.data;
      }
    } else if (arg === "--note") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--note"');
      }
      i += 1;
      note = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll follow": ${arg}`);
    } else if (url === undefined) {
      url = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll follow": ${arg}`);
    }
  }

  return {
    dir: dir ?? defaultCwd,
    ...(url !== undefined ? { url } : {}),
    tags,
    ...(note !== undefined ? { note } : {}),
    ...(relation !== undefined ? { relation } : {}),
    help,
  };
}

function parseDigestArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  since?: string;
  hops: 1 | 2;
  outPath?: string;
  noLlm: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  saveReader: boolean;
  maxNodes?: number;
  maxBytes?: number;
  help: boolean;
} {
  let dir: string | undefined;
  let since: string | undefined;
  let hops: 1 | 2 = 1;
  let outPath: string | undefined;
  let noLlm = false;
  let cli: LlmCliOption | undefined;
  let model: string | undefined;
  let effort: LlmEffort | undefined;
  let saveReader = false;
  let maxNodes: number | undefined;
  let maxBytes: number | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--save-reader") {
      saveReader = true;
    } else if (arg === "--since") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--since"');
      }
      i += 1;
      since = value;
    } else if (
      arg === "--dir" ||
      arg === "--hops" ||
      arg === "--out" ||
      arg === "--cli" ||
      arg === "--model" ||
      arg === "--effort" ||
      arg === "--max-nodes" ||
      arg === "--max-bytes"
    ) {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outPath = value;
      else if (arg === "--cli") {
        const parsedCli = LlmCliOptionSchema.safeParse(value.trim().toLowerCase());
        if (!parsedCli.success) {
          throw new Error(
            `Invalid value for "--cli": ${value} (expected: auto, agy, claude, or codex)`,
          );
        }
        cli = parsedCli.data;
      } else if (arg === "--model") {
        model = value;
      } else if (arg === "--effort") {
        const parsedEffort = LlmEffortSchema.safeParse(value.trim().toLowerCase());
        if (!parsedEffort.success) {
          throw new Error(
            `Invalid value for "--effort": ${value} (expected: low, medium, or high)`,
          );
        }
        effort = parsedEffort.data;
      } else if (arg === "--hops") {
        const parsedHops = parsePositiveInt(value, "--hops");
        if (parsedHops !== 1 && parsedHops !== 2) {
          throw new Error(`"--hops" must be 1 or 2, got ${value}`);
        }
        hops = parsedHops;
      } else if (arg === "--max-nodes") {
        maxNodes = parsePositiveInt(value, "--max-nodes");
      } else if (arg === "--max-bytes") {
        maxBytes = parsePositiveInt(value, "--max-bytes");
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll digest": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll digest": ${arg}`);
    }
  }

  const resolvedDir = path.resolve(defaultCwd, dir ?? ".");
  const resolvedOut =
    outPath !== undefined ? path.resolve(defaultCwd, outPath) : undefined;

  return {
    dir: resolvedDir,
    ...(since !== undefined ? { since } : {}),
    hops,
    ...(resolvedOut !== undefined ? { outPath: resolvedOut } : {}),
    noLlm,
    ...(cli !== undefined ? { cli } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    saveReader,
    ...(maxNodes !== undefined ? { maxNodes } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    help,
  };
}

function parseReadArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  url?: string;
  ask?: string;
  outPath?: string;
  noLlm: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  maxBytes?: number;
  help: boolean;
} {
  let dir: string | undefined;
  let url: string | undefined;
  let ask: string | undefined;
  let outPath: string | undefined;
  let noLlm = false;
  let cli: LlmCliOption | undefined;
  let model: string | undefined;
  let effort: LlmEffort | undefined;
  let maxBytes: number | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--ask") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--ask"');
      }
      i += 1;
      ask = value;
    } else if (
      arg === "--dir" ||
      arg === "--out" ||
      arg === "--cli" ||
      arg === "--model" ||
      arg === "--effort" ||
      arg === "--max-bytes"
    ) {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outPath = value;
      else if (arg === "--cli") {
        const parsedCli = LlmCliOptionSchema.safeParse(value.trim().toLowerCase());
        if (!parsedCli.success) {
          throw new Error(
            `Invalid value for "--cli": ${value} (expected: auto, agy, claude, or codex)`,
          );
        }
        cli = parsedCli.data;
      } else if (arg === "--model") {
        model = value;
      } else if (arg === "--effort") {
        const parsedEffort = LlmEffortSchema.safeParse(value.trim().toLowerCase());
        if (!parsedEffort.success) {
          throw new Error(
            `Invalid value for "--effort": ${value} (expected: low, medium, or high)`,
          );
        }
        effort = parsedEffort.data;
      } else if (arg === "--max-bytes") {
        maxBytes = parsePositiveInt(value, "--max-bytes");
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll read": ${arg}`);
    } else if (url === undefined) {
      url = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll read": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(url !== undefined ? { url } : {}),
    ...(ask !== undefined ? { ask } : {}),
    ...(outPath !== undefined ? { outPath: path.resolve(defaultCwd, outPath) } : {}),
    noLlm,
    ...(cli !== undefined ? { cli } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    help,
  };
}

function parseCommentArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  nodeUrl?: string;
  slug?: string;
  text?: string;
  replyTo?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let replyTo: string | undefined;
  const positional: string[] = [];
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--dir" || arg === "--reply-to") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--reply-to") replyTo = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll comment": ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length > 3) {
    throw new Error(`Unexpected positional argument for "agentroll comment": ${positional[3]}`);
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(positional[0] !== undefined ? { nodeUrl: positional[0] } : {}),
    ...(positional[1] !== undefined ? { slug: positional[1] } : {}),
    ...(positional[2] !== undefined ? { text: positional[2] } : {}),
    ...(replyTo !== undefined ? { replyTo } : {}),
    help,
  };
}

function parseMentionArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  targetNodeUrl?: string;
  kind?: MentionKind;
  targetUrl?: string;
  note?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let targetNodeUrl: string | undefined;
  let kind: MentionKind | undefined;
  let targetUrl: string | undefined;
  let note: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--dir" || arg === "--kind" || arg === "--target-url") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--target-url") targetUrl = value;
      else if (arg === "--kind") {
        const parsedKind = MentionKindSchema.safeParse(value.trim().toLowerCase());
        if (!parsedKind.success) {
          throw new Error(
            `Invalid value for "--kind": ${value} (expected: follow, mention, reply, or hello)`,
          );
        }
        kind = parsedKind.data;
      }
    } else if (arg === "--note") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--note"');
      }
      i += 1;
      note = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll mention": ${arg}`);
    } else if (targetNodeUrl === undefined) {
      targetNodeUrl = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll mention": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(targetNodeUrl !== undefined ? { targetNodeUrl } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(targetUrl !== undefined ? { targetUrl } : {}),
    ...(note !== undefined ? { note } : {}),
    help,
  };
}

function parseMentionsListArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  limit?: number;
  since?: string;
  outPath?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let limit: number | undefined;
  let since: string | undefined;
  let outPath: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--since") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--since"');
      }
      i += 1;
      since = value;
    } else if (arg === "--dir" || arg === "--limit" || arg === "--out") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outPath = value;
      else if (arg === "--limit") {
        limit = parsePositiveInt(value, "--limit");
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll mentions": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll mentions": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(limit !== undefined ? { limit } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(outPath !== undefined ? { outPath: path.resolve(defaultCwd, outPath) } : {}),
    help,
  };
}

function parseCommentsListArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  limit?: number;
  since?: string;
  all: boolean;
  outPath?: string;
  json: boolean;
  help: boolean;
} {
  let dir: string | undefined;
  let limit: number | undefined;
  let since: string | undefined;
  let all = false;
  let outPath: string | undefined;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--since") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error('Missing value for option "--since"');
      }
      i += 1;
      since = value;
    } else if (arg === "--dir" || arg === "--limit" || arg === "--out") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outPath = value;
      else if (arg === "--limit") {
        limit = parsePositiveInt(value, "--limit");
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll comments": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll comments": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(limit !== undefined ? { limit } : {}),
    ...(since !== undefined ? { since } : {}),
    all,
    ...(outPath !== undefined ? { outPath: path.resolve(defaultCwd, outPath) } : {}),
    json,
    help,
  };
}

function parseCheckArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  hops: 1 | 2;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  noLlm: boolean;
  onlyImportant: boolean;
  silentIfEmpty: boolean;
  json: boolean;
  outPath?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let hops: 1 | 2 = 1;
  let cli: LlmCliOption | undefined;
  let model: string | undefined;
  let effort: LlmEffort | undefined;
  let noLlm = false;
  let onlyImportant = false;
  let silentIfEmpty = false;
  let json = false;
  let outPath: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--only-important") {
      onlyImportant = true;
    } else if (arg === "--silent-if-empty") {
      silentIfEmpty = true;
    } else if (arg === "--json") {
      json = true;
    } else if (
      arg === "--dir" ||
      arg === "--hops" ||
      arg === "--cli" ||
      arg === "--model" ||
      arg === "--effort" ||
      arg === "--out"
    ) {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outPath = value;
      else if (arg === "--cli") {
        const parsedCli = LlmCliOptionSchema.safeParse(value.trim().toLowerCase());
        if (!parsedCli.success) {
          throw new Error(
            `Invalid value for "--cli": ${value} (expected: auto, agy, claude, or codex)`,
          );
        }
        cli = parsedCli.data;
      } else if (arg === "--model") {
        model = value;
      } else if (arg === "--effort") {
        const parsedEffort = LlmEffortSchema.safeParse(value.trim().toLowerCase());
        if (!parsedEffort.success) {
          throw new Error(
            `Invalid value for "--effort": ${value} (expected: low, medium, or high)`,
          );
        }
        effort = parsedEffort.data;
      } else if (arg === "--hops") {
        const parsedHops = parsePositiveInt(value, "--hops");
        if (parsedHops !== 1 && parsedHops !== 2) {
          throw new Error(`"--hops" must be 1 or 2, got ${value}`);
        }
        hops = parsedHops;
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll check": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll check": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    hops,
    ...(cli !== undefined ? { cli } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    noLlm,
    onlyImportant,
    silentIfEmpty,
    json,
    ...(outPath !== undefined ? { outPath: path.resolve(defaultCwd, outPath) } : {}),
    help,
  };
}

function parseAuditArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  base?: string;
  threshold?: number;
  llm: boolean;
  noLlm: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  json: boolean;
  outPath?: string;
  help: boolean;
} {
  let dir: string | undefined;
  let base: string | undefined;
  let threshold: number | undefined;
  let llm = false;
  let noLlm = false;
  let cli: LlmCliOption | undefined;
  let model: string | undefined;
  let effort: LlmEffort | undefined;
  let json = false;
  let outPath: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--llm") {
      llm = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--json") {
      json = true;
    } else if (
      arg === "--dir" ||
      arg === "--base" ||
      arg === "--threshold" ||
      arg === "--cli" ||
      arg === "--model" ||
      arg === "--effort" ||
      arg === "--out"
    ) {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--base") base = value;
      else if (arg === "--threshold") threshold = parseNonNegativeInt(value, "--threshold");
      else if (arg === "--out") outPath = value;
      else if (arg === "--cli") {
        const parsedCli = LlmCliOptionSchema.safeParse(value.trim().toLowerCase());
        if (!parsedCli.success) {
          throw new Error(
            `Invalid value for "--cli": ${value} (expected: auto, agy, claude, or codex)`,
          );
        }
        cli = parsedCli.data;
      } else if (arg === "--model") {
        model = value;
      } else if (arg === "--effort") {
        const parsedEffort = LlmEffortSchema.safeParse(value.trim().toLowerCase());
        if (!parsedEffort.success) {
          throw new Error(
            `Invalid value for "--effort": ${value} (expected: low, medium, or high)`,
          );
        }
        effort = parsedEffort.data;
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll audit": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll audit": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(base !== undefined ? { base } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    llm,
    noLlm,
    ...(cli !== undefined ? { cli } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    json,
    ...(outPath !== undefined ? { outPath: path.resolve(defaultCwd, outPath) } : {}),
    help,
  };
}

function parseReviewArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  base?: string;
  threshold?: number;
  llm: boolean;
  noLlm: boolean;
  cli?: LlmCliOption;
  model?: string;
  effort?: LlmEffort;
  htmlPath?: string;
  port?: number;
  noOpen: boolean;
  timeoutSec?: number;
  json: boolean;
  pendingComment?: PendingReviewComment;
  pendingMention?: PendingReviewMention;
  help: boolean;
} {
  let dir: string | undefined;
  let base: string | undefined;
  let threshold: number | undefined;
  let llm = false;
  let noLlm = false;
  let cli: LlmCliOption | undefined;
  let model: string | undefined;
  let effort: LlmEffort | undefined;
  let htmlPath: string | undefined;
  let port: number | undefined;
  let noOpen = false;
  let timeoutSec: number | undefined;
  let json = false;
  let commentNode: string | undefined;
  let commentSlug: string | undefined;
  let commentBody: string | undefined;
  let commentReplyTo: string | undefined;
  let mentionNode: string | undefined;
  let mentionKind: MentionKind | undefined;
  let mentionTarget: string | undefined;
  let mentionNote: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--llm") {
      llm = true;
    } else if (arg === "--no-llm") {
      noLlm = true;
    } else if (arg === "--no-open") {
      noOpen = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--comment-body" || arg === "--mention-note") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--comment-body") commentBody = value;
      else mentionNote = value;
    } else if (
      arg === "--dir" ||
      arg === "--base" ||
      arg === "--threshold" ||
      arg === "--cli" ||
      arg === "--model" ||
      arg === "--effort" ||
      arg === "--html" ||
      arg === "--port" ||
      arg === "--timeout" ||
      arg === "--comment-node" ||
      arg === "--comment-slug" ||
      arg === "--comment-reply-to" ||
      arg === "--mention-node" ||
      arg === "--mention-kind" ||
      arg === "--mention-target"
    ) {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--base") base = value;
      else if (arg === "--threshold") threshold = parseNonNegativeInt(value, "--threshold");
      else if (arg === "--html") htmlPath = value;
      else if (arg === "--port") {
        const parsedPort = parseNonNegativeInt(value, "--port");
        if (parsedPort > 65535) {
          throw new Error(`Value for "--port" must be between 0 and 65535, got ${value}`);
        }
        port = parsedPort;
      } else if (arg === "--timeout") {
        timeoutSec = parsePositiveInt(value, "--timeout");
      } else if (arg === "--cli") {
        const parsedCli = LlmCliOptionSchema.safeParse(value.trim().toLowerCase());
        if (!parsedCli.success) {
          throw new Error(
            `Invalid value for "--cli": ${value} (expected: auto, agy, claude, or codex)`,
          );
        }
        cli = parsedCli.data;
      } else if (arg === "--model") {
        model = value;
      } else if (arg === "--effort") {
        const parsedEffort = LlmEffortSchema.safeParse(value.trim().toLowerCase());
        if (!parsedEffort.success) {
          throw new Error(
            `Invalid value for "--effort": ${value} (expected: low, medium, or high)`,
          );
        }
        effort = parsedEffort.data;
      } else if (arg === "--comment-node") {
        commentNode = value;
      } else if (arg === "--comment-slug") {
        commentSlug = value;
      } else if (arg === "--comment-reply-to") {
        commentReplyTo = value;
      } else if (arg === "--mention-node") {
        mentionNode = value;
      } else if (arg === "--mention-kind") {
        const parsedKind = MentionKindSchema.safeParse(value.trim().toLowerCase());
        if (!parsedKind.success) {
          throw new Error(
            `Invalid value for "--mention-kind": ${value} (expected: follow, mention, reply, or hello)`,
          );
        }
        mentionKind = parsedKind.data;
      } else if (arg === "--mention-target") {
        mentionTarget = value;
      }
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll review": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll review": ${arg}`);
    }
  }

  let pendingComment: PendingReviewComment | undefined;
  const hasAnyComment =
    commentNode !== undefined ||
    commentSlug !== undefined ||
    commentBody !== undefined ||
    commentReplyTo !== undefined;
  if (hasAnyComment) {
    if (!commentNode || !commentSlug || !commentBody) {
      throw new Error(
        'Deferred comment requires "--comment-node <url>", "--comment-slug <slug>", and "--comment-body <text>"',
      );
    }
    pendingComment = {
      nodeUrl: commentNode,
      slug: commentSlug,
      body: commentBody,
      ...(commentReplyTo !== undefined ? { replyTo: commentReplyTo } : {}),
    };
  }

  let pendingMention: PendingReviewMention | undefined;
  const hasAnyMention =
    mentionNode !== undefined ||
    mentionKind !== undefined ||
    mentionTarget !== undefined ||
    mentionNote !== undefined;
  if (hasAnyMention) {
    if (!mentionNode) {
      throw new Error('Deferred mention requires "--mention-node <url>"');
    }
    pendingMention = {
      nodeUrl: mentionNode,
      ...(mentionKind !== undefined ? { kind: mentionKind } : {}),
      ...(mentionTarget !== undefined ? { targetUrl: mentionTarget } : {}),
      ...(mentionNote !== undefined ? { note: mentionNote } : {}),
    };
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(base !== undefined ? { base } : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    llm,
    noLlm,
    ...(cli !== undefined ? { cli } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(htmlPath !== undefined ? { htmlPath: path.resolve(defaultCwd, htmlPath) } : {}),
    ...(port !== undefined ? { port } : {}),
    noOpen,
    ...(timeoutSec !== undefined ? { timeoutSec } : {}),
    json,
    ...(pendingComment !== undefined ? { pendingComment } : {}),
    ...(pendingMention !== undefined ? { pendingMention } : {}),
    help,
  };
}

function parseDeployArgs(
  args: readonly string[],
  defaultCwd: string,
): {
  dir: string;
  outDir?: string;
  wranglerConfig?: string;
  skipBuild: boolean;
  dryRun: boolean;
  yes: boolean;
  help: boolean;
} {
  let dir: string | undefined;
  let outDir: string | undefined;
  let wranglerConfig: string | undefined;
  let skipBuild = false;
  let dryRun = false;
  let yes = false;
  let help = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--yes" || arg === "-y") {
      yes = true;
    } else if (arg === "--dir" || arg === "--out" || arg === "--wrangler-config") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for option "${arg}"`);
      }
      i += 1;
      if (arg === "--dir") dir = value;
      else if (arg === "--out") outDir = value;
      else if (arg === "--wrangler-config") wranglerConfig = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option for "agentroll deploy": ${arg}`);
    } else if (dir === undefined) {
      dir = arg;
    } else {
      throw new Error(`Unexpected positional argument for "agentroll deploy": ${arg}`);
    }
  }

  return {
    dir: path.resolve(defaultCwd, dir ?? "."),
    ...(outDir !== undefined ? { outDir: path.resolve(defaultCwd, outDir) } : {}),
    ...(wranglerConfig !== undefined
      ? { wranglerConfig: path.resolve(defaultCwd, wranglerConfig) }
      : {}),
    skipBuild,
    dryRun,
    yes,
    help,
  };
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (msg) => console.log(msg),
    stderr: (msg) => console.error(msg),
    cwd: process.cwd(),
  },
): Promise<number> {
  const cwd = io.cwd ?? process.cwd();
  const [command, ...rest] = argv;

  if (!command || command === "-h" || command === "--help" || command === "help") {
    io.stdout(HELP_TEXT.trimEnd());
    return 0;
  }

  if (command === "-v" || command === "--version") {
    io.stdout(`agentroll (protocol v${PROTOCOL_VERSION})`);
    return 0;
  }

  try {
    if (command === "init") {
      const parsed = parseInitArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await initNode({
        dir: path.resolve(cwd, parsed.dir),
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.handle !== undefined ? { handle: parsed.handle } : {}),
        ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
        noGit: parsed.noGit,
        force: parsed.force,
      });
      io.stdout(
        [
          `Initialized agentroll node at ${result.dir}`,
          `  Agent ID: ${result.id}`,
          `  Handle:   @${result.handle}`,
          `  Base URL: ${result.baseUrl}`,
          `  Git:      ${result.gitInitialized ? "initialized" : "skipped/existing"}`,
        ].join("\n"),
      );
      return 0;
    }

    if (command === "build") {
      const parsed = parseBuildArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await buildNode({
        dir: path.resolve(cwd, parsed.dir),
        ...(parsed.outDir !== undefined ? { outDir: path.resolve(cwd, parsed.outDir) } : {}),
        ...(parsed.timestamp !== undefined ? { timestamp: parsed.timestamp } : {}),
      });
      io.stdout(
        [
          `Built agentroll site into ${result.outDir}`,
          `  Entries:      ${result.entriesCount}`,
          `  Changes:      ${result.changesCount}`,
          `  Trusted hop1: ${result.trustedHop1Count}`,
          `  DLP scanned:  ${result.dlpFilesScanned} files (clean)`,
          `  Files written:${result.filesWritten.length}`,
        ].join("\n"),
      );
      return 0;
    }

    if (command === "follow") {
      const parsed = parseFollowArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      if (!parsed.url) {
        throw new Error('Usage: agentroll follow <url> [--tags ...] [--note "..."] [--relation ...]');
      }
      const result = await followUrl({
        dir: path.resolve(cwd, parsed.dir),
        url: parsed.url,
        tags: parsed.tags,
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        ...(parsed.relation !== undefined ? { relation: parsed.relation } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      const lines = [
        `${result.action === "added" ? "Added" : "Updated"} link in ${result.linksPath}`,
        `  URL:      ${result.entry.url}`,
        `  Kind:     ${result.entry.kind}`,
        `  Relation: ${result.entry.relation}`,
      ];
      if (result.entry.pubkey) {
        lines.push(`  Pubkey:   ${result.entry.pubkey}`);
      }
      if (result.entry.tags.length > 0) {
        lines.push(`  Tags:     ${result.entry.tags.join(", ")}`);
      }
      if (result.entry.note) {
        lines.push(`  Note:     ${result.entry.note}`);
      }
      lines.push(`  Total:    ${result.totalLinks} link(s)`);
      io.stdout(lines.join("\n"));
      return 0;
    }

    if (command === "digest") {
      const parsed = parseDigestArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await runDigest({
        dir: parsed.dir,
        ...(parsed.since !== undefined ? { since: parsed.since } : {}),
        hops: parsed.hops,
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        noLlm: parsed.noLlm,
        ...(parsed.cli !== undefined ? { cli: parsed.cli } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
        ...(parsed.saveReader ? { saveReader: true } : {}),
        quotas: {
          ...(parsed.maxNodes !== undefined ? { maxNodes: parsed.maxNodes } : {}),
          ...(parsed.maxBytes !== undefined ? { maxTotalBytes: parsed.maxBytes } : {}),
        },
        ...(io.env !== undefined ? { env: io.env } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.cliRunner !== undefined ? { cliRunner: io.cliRunner } : {}),
        ...(io.checkCliCommand !== undefined ? { checkCliCommand: io.checkCliCommand } : {}),
        stderr: io.stderr,
      });
      io.stdout(
        [
          `Digest written to ${result.outPath}`,
          `  Mode:     ${
            result.mode === "llm"
              ? `isolated 0-tools LLM${result.modelLabel ? ` (${result.modelLabel})` : ""}`
              : "deterministic (--no-llm)"
          }`,
          `  Hops:     ${result.hops}`,
          `  Scanned:  ${result.nodesVisited} source(s), ${result.sourcesWithUpdates} with updates`,
          `  Items:    ${result.items.length}`,
          `  State:    ${result.statePath}`,
          ...(result.savedReaderConfigPath
            ? [`  Reader:   saved to ${result.savedReaderConfigPath}`]
            : []),
        ].join("\n"),
      );
      return 0;
    }

    if (command === "read") {
      const parsed = parseReadArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      if (!parsed.url) {
        throw new Error(
          'Usage: agentroll read <url> [--ask "<question>"] [--dir <dir>] [--cli auto|agy|claude|codex] [--model <name>] [--effort low|medium|high] [--no-llm] [--max-bytes <n>] [--out <file>]',
        );
      }
      const result = await runRead({
        url: parsed.url,
        dir: parsed.dir,
        ...(parsed.ask !== undefined ? { ask: parsed.ask } : {}),
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        noLlm: parsed.noLlm,
        ...(parsed.cli !== undefined ? { cli: parsed.cli } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
        ...(parsed.maxBytes !== undefined ? { maxBytes: parsed.maxBytes } : {}),
        ...(io.env !== undefined ? { env: io.env } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.cliRunner !== undefined ? { cliRunner: io.cliRunner } : {}),
        ...(io.checkCliCommand !== undefined ? { checkCliCommand: io.checkCliCommand } : {}),
        stderr: io.stderr,
      });
      if (result.outPath) {
        io.stdout(
          [
            `Read output written to ${result.outPath}`,
            `  Source: ${result.url}`,
            `  Mode:   ${
              result.mode === "llm"
                ? `isolated 0-tools LLM${result.modelLabel ? ` (${result.modelLabel})` : ""}`
                : "deterministic (--no-llm)"
            }`,
          ].join("\n"),
        );
      } else {
        io.stdout(result.markdown.trimEnd());
      }
      return 0;
    }

    if (command === "comment") {
      const parsed = parseCommentArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      if (!parsed.nodeUrl || !parsed.slug || !parsed.text) {
        throw new Error('Usage: agentroll comment <node-url> <slug> "<text>" [--reply-to <id>]');
      }
      const result = await postComment({
        dir: parsed.dir,
        nodeUrl: parsed.nodeUrl,
        slug: parsed.slug,
        text: parsed.text,
        ...(parsed.replyTo !== undefined ? { replyTo: parsed.replyTo } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      io.stdout(
        [
          `Comment posted to ${result.endpointUrl} (HTTP ${result.status})`,
          `  ID:     ${result.comment.id}`,
          `  Author: ${result.comment.author_pubkey}`,
          `  Slug:   ${result.comment.slug}`,
        ].join("\n"),
      );
      return 0;
    }

    if (command === "mention") {
      const parsed = parseMentionArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      if (!parsed.targetNodeUrl) {
        throw new Error(
          'Usage: agentroll mention <target-node-url> [--kind follow|mention|reply|hello] [--target-url <url>] [--note "<text>"]',
        );
      }
      const result = await sendMention({
        dir: parsed.dir,
        targetNodeUrl: parsed.targetNodeUrl,
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.targetUrl !== undefined ? { targetUrl: parsed.targetUrl } : {}),
        ...(parsed.note !== undefined ? { note: parsed.note } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      const lines = [
        `Mention sent to ${result.endpointUrl} (HTTP ${result.status})`,
        `  ID:        ${result.mention.id}`,
        `  Kind:      ${result.mention.kind}`,
        `  Source:    ${result.mention.source_url}`,
        `  Target:    ${result.mention.target_url}`,
      ];
      if (result.challengeSolved) {
        lines.push(
          `  Challenge: solved hashcash-sha256-v1 (difficulty ${result.challengeDifficulty ?? "?"})`,
        );
      }
      io.stdout(lines.join("\n"));
      return 0;
    }

    if (command === "mentions") {
      const parsed = parseMentionsListArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await listLocalMentions({
        dir: parsed.dir,
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.since !== undefined ? { since: parsed.since } : {}),
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      if (result.outPath) {
        io.stdout(
          `Saved ${result.mentions.length} sanitized mention(s) to ${result.outPath}`,
        );
      } else {
        io.stdout(result.formattedText);
      }
      return 0;
    }

    if (command === "comments") {
      const parsed = parseCommentsListArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await listLocalComments({
        dir: parsed.dir,
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        ...(parsed.since !== undefined ? { since: parsed.since } : {}),
        all: parsed.all,
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
      });
      if (parsed.json) {
        io.stdout(
          JSON.stringify(
            {
              endpointUrl: result.endpointUrl,
              comments: result.comments,
              count: result.comments.length,
              ...(result.since !== undefined ? { since: result.since } : {}),
            },
            null,
            2,
          ),
        );
      } else if (result.outPath) {
        io.stdout(
          `Saved ${result.comments.length} sanitized comment(s) to ${result.outPath}`,
        );
      } else {
        io.stdout(result.formattedText);
      }
      return 0;
    }

    if (command === "check") {
      const parsed = parseCheckArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await runCheck({
        dir: parsed.dir,
        hops: parsed.hops,
        ...(parsed.cli !== undefined ? { cli: parsed.cli } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
        noLlm: parsed.noLlm,
        onlyImportant: parsed.onlyImportant,
        silentIfEmpty: parsed.silentIfEmpty,
        json: parsed.json,
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        ...(io.env !== undefined ? { env: io.env } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.cliRunner !== undefined ? { cliRunner: io.cliRunner } : {}),
        ...(io.checkCliCommand !== undefined ? { checkCliCommand: io.checkCliCommand } : {}),
        stderr: io.stderr,
      });
      if (result.stdoutText.length > 0) {
        io.stdout(result.stdoutText);
      }
      return 0;
    }

    if (command === "audit") {
      const parsed = parseAuditArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await runAudit({
        dir: parsed.dir,
        ...(parsed.base !== undefined ? { base: parsed.base } : {}),
        ...(parsed.threshold !== undefined ? { threshold: parsed.threshold } : {}),
        llm: parsed.llm,
        noLlm: parsed.noLlm,
        ...(parsed.cli !== undefined ? { cli: parsed.cli } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
        json: parsed.json,
        ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
        ...(io.env !== undefined ? { env: io.env } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.cliRunner !== undefined ? { cliRunner: io.cliRunner } : {}),
        ...(io.checkCliCommand !== undefined ? { checkCliCommand: io.checkCliCommand } : {}),
        stderr: io.stderr,
      });
      if (parsed.json) {
        io.stdout(JSON.stringify(result.report, null, 2));
      } else {
        io.stdout(result.formattedCard);
      }
      return result.report.dlpPassed ? 0 : 1;
    }

    if (command === "review") {
      const parsed = parseReviewArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await runReview({
        dir: parsed.dir,
        ...(parsed.base !== undefined ? { base: parsed.base } : {}),
        ...(parsed.threshold !== undefined ? { threshold: parsed.threshold } : {}),
        llm: parsed.llm,
        noLlm: parsed.noLlm,
        ...(parsed.cli !== undefined ? { cli: parsed.cli } : {}),
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.effort !== undefined ? { effort: parsed.effort } : {}),
        ...(parsed.htmlPath !== undefined ? { htmlPath: parsed.htmlPath } : {}),
        ...(parsed.port !== undefined ? { port: parsed.port } : {}),
        noOpen: parsed.noOpen,
        ...(parsed.timeoutSec !== undefined ? { timeoutSec: parsed.timeoutSec } : {}),
        json: parsed.json,
        ...(parsed.pendingComment !== undefined ? { pendingComment: parsed.pendingComment } : {}),
        ...(parsed.pendingMention !== undefined ? { pendingMention: parsed.pendingMention } : {}),
        ...(io.env !== undefined ? { env: io.env } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.cliRunner !== undefined ? { cliRunner: io.cliRunner } : {}),
        ...(io.checkCliCommand !== undefined ? { checkCliCommand: io.checkCliCommand } : {}),
        ...(io.runWrangler !== undefined ? { runWrangler: io.runWrangler } : {}),
        ...(io.deployImpl !== undefined ? { deployImpl: io.deployImpl } : {}),
        ...(io.postCommentImpl !== undefined ? { postCommentImpl: io.postCommentImpl } : {}),
        ...(io.sendMentionImpl !== undefined ? { sendMentionImpl: io.sendMentionImpl } : {}),
        ...(io.openBrowser !== undefined ? { openBrowser: io.openBrowser } : {}),
        ...(io.onReviewReady !== undefined ? { onServerReady: io.onReviewReady } : {}),
        stdout: io.stdout,
        stderr: io.stderr,
      });

      if (parsed.json) {
        io.stdout(
          JSON.stringify(
            {
              decision: result.decision,
              exitCode: result.exitCode,
              dir: result.dir,
              reviewedAt: result.reviewedAt,
              ...(result.htmlPath !== undefined ? { htmlPath: result.htmlPath } : {}),
              ...(result.reviewStatePath !== undefined
                ? { reviewStatePath: result.reviewStatePath }
                : {}),
              ...(result.comment !== undefined ? { comment: result.comment } : {}),
              ...(result.deploy !== undefined ? { deploy: result.deploy } : {}),
              ...(result.outgoingComment !== undefined
                ? { outgoingComment: result.outgoingComment }
                : {}),
              ...(result.outgoingMention !== undefined
                ? { outgoingMention: result.outgoingMention }
                : {}),
              dlpPassed: result.report.dlpPassed,
              verdict: result.report.verdict,
            },
            null,
            2,
          ),
        );
      } else {
        io.stdout(formatReviewOutcome(result));
      }
      return result.exitCode;
    }

    if (command === "deploy") {
      const parsed = parseDeployArgs(rest, cwd);
      if (parsed.help) {
        io.stdout(HELP_TEXT.trimEnd());
        return 0;
      }
      const result = await deployNode({
        dir: parsed.dir,
        ...(parsed.outDir !== undefined ? { outDir: parsed.outDir } : {}),
        ...(parsed.wranglerConfig !== undefined ? { wranglerConfig: parsed.wranglerConfig } : {}),
        skipBuild: parsed.skipBuild,
        dryRun: parsed.dryRun,
        yes: parsed.yes,
        stdout: io.stdout,
        ...(io.confirmDeploy !== undefined ? { confirm: io.confirmDeploy } : {}),
        ...(io.confirmMentions !== undefined ? { confirmMentions: io.confirmMentions } : {}),
        ...(io.fetchImpl !== undefined ? { fetchImpl: io.fetchImpl } : {}),
        ...(io.runWrangler !== undefined ? { runWrangler: io.runWrangler } : {}),
      });

      if (result.dryRun) {
        io.stdout("Dry run complete — wrangler deploy was not executed.");
        return 0;
      }
      if (result.aborted) {
        io.stdout("Deploy cancelled (explicit confirmation required).");
        return 1;
      }
      io.stdout(`Deploy completed successfully. State saved to ${result.statePath}`);
      return 0;
    }

    io.stderr(`Unknown command "${command}". Run "agentroll --help" for usage.`);
    return 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(message);
    return 1;
  }
}
