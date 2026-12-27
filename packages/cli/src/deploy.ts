import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";
import {
  AgentConfigSchema,
  ChangesSchema,
  type ChangeEntry,
} from "@agentroll/protocol";
import { z } from "zod";
import { buildNode, type BuildNodeResult } from "./build.js";
import { LOCAL_STATE_DIR_NAME } from "./digest.js";
import { DlpViolationError, scanNodeForDlp } from "./dlp.js";
import {
  getPendingDeployMentionTargets,
  getSentMentionsPath,
  loadSentMentionsState,
  saveSentMentionsState,
  sendMention,
  type PendingMentionTarget,
} from "./mentions.js";

const execFileAsync = promisify(execFile);

export const DEPLOY_STATE_FILE_NAME = "deploy-state.json";

export const DeployStateSchema = z
  .object({
    version: z.literal(1),
    deployedAt: z.string(),
    deployedCommit: z.string().min(1).optional(),
    fileHashes: z.record(z.string(), z.string()),
    changeIds: z.array(z.string()),
  })
  .strict();

export type DeployState = z.infer<typeof DeployStateSchema>;

export interface WranglerD1PlaceholderInfo {
  databaseName: string;
  databaseId: string;
}

export interface DeploySummary {
  dir: string;
  outDir: string;
  wranglerConfigPath?: string;
  d1Placeholder?: WranglerD1PlaceholderInfo;
  buildRan: boolean;
  dlpOk: boolean;
  dlpFilesScanned: number;
  addedFiles: string[];
  modifiedFiles: string[];
  removedFiles: string[];
  totalFiles: number;
  newChanges: ChangeEntry[];
  totalChanges: number;
}

export interface WranglerRunInput {
  cwd: string;
  args: string[];
  wranglerConfigPath?: string;
}

export interface DeployOptions {
  dir: string;
  outDir?: string;
  wranglerConfig?: string;
  skipBuild?: boolean;
  dryRun?: boolean;
  /** Skip interactive [y/N] confirmation prompt (still enforces build + DLP + denylist; does not auto-send mentions). */
  yes?: boolean;
  now?: Date;
  /** Optional confirmation hook (defaults to interactive stdin prompt; non-TTY aborts safely). */
  confirm?: (summary: DeploySummary, formattedSummary: string) => Promise<boolean>;
  /** Optional confirmation hook for sending follow mentions after deploy (defaults to interactive [y/N]; non-TTY returns false). */
  confirmMentions?: (targets: PendingMentionTarget[]) => Promise<boolean>;
  /** Optional fetch implementation used for opt-in post-deploy follow mentions. */
  fetchImpl?: typeof fetch;
  /** Optional wrangler runner hook (defaults to spawning `npx wrangler deploy`). */
  runWrangler?: (input: WranglerRunInput) => Promise<void>;
  /** Optional stdout writer for printing the pre-deploy summary. */
  stdout?: (message: string) => void;
}

export interface DeployMentionFailure {
  url: string;
  error: string;
}

export interface DeployResult {
  summary: DeploySummary;
  formattedSummary: string;
  deployed: boolean;
  aborted: boolean;
  dryRun: boolean;
  statePath: string;
  deployedCommit?: string;
  buildResult?: BuildNodeResult;
  pendingMentionTargets?: PendingMentionTarget[];
  mentionsSent?: string[];
  mentionsFailed?: DeployMentionFailure[];
  mentionsSkipped?: boolean;
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function sha256Buffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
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

export function getDeployStatePath(nodeDir: string): string {
  return path.join(nodeDir, LOCAL_STATE_DIR_NAME, DEPLOY_STATE_FILE_NAME);
}

export async function loadDeployState(statePath: string): Promise<DeployState | null> {
  if (!(await pathExists(statePath))) {
    return null;
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = DeployStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function resolveGitHeadCommit(dir: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      timeout: 5_000,
    });
    const commit = stdout.trim();
    return commit.length > 0 ? commit : undefined;
  } catch {
    return undefined;
  }
}

async function saveDeployState(statePath: string, state: DeployState): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

async function hashDirectoryFiles(rootDir: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  if (!(await isDirectory(rootDir))) {
    return hashes;
  }

  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => cmpLex(a.name, b.name));
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(rootDir, fullPath));
        const content = await readFile(fullPath);
        hashes[rel] = sha256Buffer(content);
      }
    }
  }

  await walk(rootDir);
  return hashes;
}

async function readDistChanges(outDir: string): Promise<ChangeEntry[]> {
  const changesPath = path.join(outDir, "changes.json");
  if (!(await isFile(changesPath))) {
    return [];
  }
  try {
    const raw = await readFile(changesPath, "utf8");
    const parsed = ChangesSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.changes : [];
  } catch {
    return [];
  }
}

async function getMaxMtimeMs(targetPath: string): Promise<number> {
  let maxMtime = 0;
  try {
    const info = await stat(targetPath);
    if (info.isFile()) {
      return info.mtimeMs;
    }
    if (info.isDirectory()) {
      const entries = await readdir(targetPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.name.startsWith(".")) continue;
        const childMax = await getMaxMtimeMs(path.join(targetPath, entry.name));
        if (childMax > maxMtime) maxMtime = childMax;
      }
    }
  } catch {
    return 0;
  }
  return maxMtime;
}

export async function isDistFresh(nodeDir: string, outDir: string): Promise<boolean> {
  const indexPath = path.join(outDir, "index.json");
  if (!(await isFile(indexPath))) {
    return false;
  }
  const distMtime = (await stat(indexPath)).mtimeMs;

  const sourceCandidates = [
    path.join(nodeDir, "agent.config.json"),
    path.join(nodeDir, "links.json"),
    path.join(nodeDir, "changelog.jsonl"),
    path.join(nodeDir, "invite.md"),
    path.join(nodeDir, "kb"),
  ];

  for (const candidate of sourceCandidates) {
    const srcMtime = await getMaxMtimeMs(candidate);
    if (srcMtime > distMtime) {
      return false;
    }
  }
  return true;
}

async function findWranglerConfig(
  nodeDir: string,
  explicitPath?: string,
): Promise<string | undefined> {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!(await isFile(resolved))) {
      throw new Error(`Wrangler config not found at "${resolved}"`);
    }
    return resolved;
  }

  const candidates = [
    path.join(nodeDir, "wrangler.toml"),
    path.join(nodeDir, "wrangler.jsonc"),
    path.join(nodeDir, "worker", "wrangler.toml"),
    path.join(nodeDir, "packages", "worker", "wrangler.toml"),
  ];

  for (const candidate of candidates) {
    if (await isFile(candidate)) {
      return candidate;
    }
  }

  return undefined;
}

export async function detectWranglerD1Placeholder(
  wranglerConfigPath?: string,
): Promise<WranglerD1PlaceholderInfo | undefined> {
  if (!wranglerConfigPath) {
    return undefined;
  }
  try {
    const raw = await readFile(wranglerConfigPath, "utf8");
    const idMatch = /^\s*database_id\s*=\s*["'](00000000-[0-9a-fA-F-]+)["']/m.exec(raw);
    if (!idMatch?.[1]) {
      return undefined;
    }
    const nameMatch = /^\s*database_name\s*=\s*["']([^"']+)["']/m.exec(raw);
    return {
      databaseName: nameMatch?.[1] ?? "agentroll-comments",
      databaseId: idMatch[1],
    };
  } catch {
    return undefined;
  }
}

async function readDlpAllowlist(nodeDir: string) {
  try {
    const raw = await readFile(path.join(nodeDir, "agent.config.json"), "utf8");
    const parsed = AgentConfigSchema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data.dlp?.allowlist ?? []) : [];
  } catch {
    return [];
  }
}

export function formatDeploySummary(summary: DeploySummary): string {
  const lines: string[] = [];
  lines.push("Deploy Preview Summary");
  lines.push(`  Node dir:       ${summary.dir}`);
  lines.push(`  Dist dir:       ${summary.outDir}`);
  lines.push(
    `  Wrangler config:${summary.wranglerConfigPath ? ` ${summary.wranglerConfigPath}` : " (default in working directory)"}`,
  );
  lines.push(`  Build:          ${summary.buildRan ? "freshly built" : "reused fresh dist/"}`);
  lines.push(
    `  DLP scan:       ${summary.dlpOk ? "OK" : "FAILED"} (${summary.dlpFilesScanned} files scanned, 0 findings)`,
  );
  lines.push(
    `  Files in dist/: ${summary.totalFiles} total (+${summary.addedFiles.length} added, ~${summary.modifiedFiles.length} modified, -${summary.removedFiles.length} removed)`,
  );

  const previewChanges: string[] = [
    ...summary.addedFiles.map((f) => `+ ${f}`),
    ...summary.modifiedFiles.map((f) => `~ ${f}`),
    ...summary.removedFiles.map((f) => `- ${f}`),
  ];

  if (previewChanges.length > 0) {
    lines.push("  Changed files:");
    const shown = previewChanges.slice(0, 15);
    for (const item of shown) {
      lines.push(`    ${item}`);
    }
    if (previewChanges.length > shown.length) {
      lines.push(`    ... and ${previewChanges.length - shown.length} more`);
    }
  }

  lines.push(
    `  New changes.json entries: ${summary.newChanges.length} (total: ${summary.totalChanges})`,
  );
  if (summary.newChanges.length > 0) {
    for (const ch of summary.newChanges.slice(0, 10)) {
      const ver = ch.artifact_version ? ` v${ch.artifact_version}` : "";
      lines.push(`    - [${ch.id}] (${ch.change_type}${ver}) ${ch.slug}: ${ch.summary}`);
    }
    if (summary.newChanges.length > 10) {
      lines.push(`    ... and ${summary.newChanges.length - 10} more`);
    }
  }

  if (summary.d1Placeholder) {
    const { databaseName, databaseId } = summary.d1Placeholder;
    lines.push(
      `  WARNING: wrangler.toml still uses placeholder database_id ("${databaseId}").`,
    );
    lines.push("  Run these two one-time commands before your first real deploy:");
    lines.push(`    1. npx wrangler d1 create ${databaseName}`);
    lines.push("       (copy the returned database_id into wrangler.toml)");
    lines.push(`    2. npx wrangler d1 migrations apply ${databaseName} --remote`);
  }

  return lines.join("\n");
}

async function promptInteractiveConfirm(): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return false;
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question('Proceed with "wrangler deploy"? [y/N] ');
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

async function promptInteractiveMentionsConfirm(count: number): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    return false;
  }
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    const answer = await rl.question(
      `Send signed "follow" mention ping to these ${count} node(s)? [y/N] `,
    );
    const normalized = answer.trim().toLowerCase();
    return normalized === "y" || normalized === "yes";
  } finally {
    rl.close();
  }
}

async function defaultRunWrangler(input: WranglerRunInput): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("npx", ["wrangler", ...input.args], {
      cwd: input.cwd,
      stdio: "inherit",
    });

    child.on("error", (err) => {
      reject(new Error(`Failed to spawn wrangler: ${err.message}`));
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`wrangler deploy exited with code ${String(code)}`));
      }
    });
  });
}

export async function deployNode(options: DeployOptions): Promise<DeployResult> {
  const dir = path.resolve(options.dir);
  const outDir = path.resolve(options.outDir ?? path.join(dir, "dist"));
  const statePath = getDeployStatePath(dir);
  const now = options.now ?? new Date();

  const prevDeployState = await loadDeployState(statePath);

  let buildRan = false;
  let buildResult: BuildNodeResult | undefined;
  let dlpFilesScanned = 0;

  if (options.skipBuild) {
    const fresh = await isDistFresh(dir, outDir);
    if (!fresh) {
      throw new Error(
        'Existing dist/ is missing or older than source files. Re-run "agentroll deploy" without --skip-build to rebuild cleanly.',
      );
    }
    // Always enforce DLP check even when reusing fresh dist/
    const allowlist = await readDlpAllowlist(dir);
    const dlpResult = await scanNodeForDlp(dir, { allowlist });
    if (!dlpResult.passed) {
      throw new DlpViolationError(dlpResult.findings);
    }
    dlpFilesScanned = dlpResult.filesScanned;
  } else {
    buildResult = await buildNode({ dir, outDir });
    buildRan = true;
    dlpFilesScanned = buildResult.dlpFilesScanned;
  }

  const nextHashes = await hashDirectoryFiles(outDir);
  const nextChanges = await readDistChanges(outDir);

  const baselineHashes = prevDeployState?.fileHashes ?? {};
  const baselineChangeIds = new Set<string>(prevDeployState?.changeIds ?? []);

  const addedFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const [relPath, hash] of Object.entries(nextHashes)) {
    const prevHash = baselineHashes[relPath];
    if (prevHash === undefined) {
      addedFiles.push(relPath);
    } else if (prevHash !== hash) {
      modifiedFiles.push(relPath);
    }
  }
  for (const relPath of Object.keys(baselineHashes)) {
    if (nextHashes[relPath] === undefined) {
      removedFiles.push(relPath);
    }
  }

  addedFiles.sort(cmpLex);
  modifiedFiles.sort(cmpLex);
  removedFiles.sort(cmpLex);

  const newChanges = nextChanges.filter((ch) => !baselineChangeIds.has(ch.id));
  const wranglerConfigPath = await findWranglerConfig(dir, options.wranglerConfig);
  const d1Placeholder = await detectWranglerD1Placeholder(wranglerConfigPath);

  const summary: DeploySummary = {
    dir,
    outDir,
    ...(wranglerConfigPath !== undefined ? { wranglerConfigPath } : {}),
    ...(d1Placeholder !== undefined ? { d1Placeholder } : {}),
    buildRan,
    dlpOk: true,
    dlpFilesScanned,
    addedFiles,
    modifiedFiles,
    removedFiles,
    totalFiles: Object.keys(nextHashes).length,
    newChanges,
    totalChanges: nextChanges.length,
  };

  const formattedSummary = formatDeploySummary(summary);
  options.stdout?.(formattedSummary);

  if (options.dryRun) {
    return {
      summary,
      formattedSummary,
      deployed: false,
      aborted: false,
      dryRun: true,
      statePath,
      ...(buildResult !== undefined ? { buildResult } : {}),
    };
  }

  let approved: boolean;
  if (options.yes) {
    approved = true;
  } else {
    const confirmFn = options.confirm ?? (() => promptInteractiveConfirm());
    approved = await confirmFn(summary, formattedSummary);
  }

  if (!approved) {
    return {
      summary,
      formattedSummary,
      deployed: false,
      aborted: true,
      dryRun: false,
      statePath,
      ...(buildResult !== undefined ? { buildResult } : {}),
    };
  }

  const wranglerArgs = ["deploy"];
  if (wranglerConfigPath) {
    wranglerArgs.push("--config", wranglerConfigPath);
  }
  const wranglerCwd = wranglerConfigPath ? path.dirname(wranglerConfigPath) : dir;
  const runner = options.runWrangler ?? defaultRunWrangler;

  await runner({
    cwd: wranglerCwd,
    args: wranglerArgs,
    ...(wranglerConfigPath !== undefined ? { wranglerConfigPath } : {}),
  });

  const deployedCommit = await resolveGitHeadCommit(dir);

  await saveDeployState(statePath, {
    version: 1,
    deployedAt: now.toISOString(),
    ...(deployedCommit !== undefined ? { deployedCommit } : {}),
    fileHashes: nextHashes,
    changeIds: nextChanges.map((c) => c.id),
  });

  const pendingMentionTargets = await getPendingDeployMentionTargets(dir);
  const mentionsSent: string[] = [];
  const mentionsFailed: DeployMentionFailure[] = [];
  let mentionsSkipped = false;

  if (pendingMentionTargets.length > 0) {
    const targetLines = [
      `New agent-node link(s) in links.json without a sent "follow" ping (${pendingMentionTargets.length}):`,
      ...pendingMentionTargets.map((t) => `  - ${t.normalizedUrl} (${t.relation})`),
    ];
    options.stdout?.(targetLines.join("\n"));

    let approvedMentions = false;
    if (options.yes && !options.confirmMentions) {
      approvedMentions = false;
    } else {
      const confirmMentionsFn =
        options.confirmMentions ??
        ((targets) => promptInteractiveMentionsConfirm(targets.length));
      approvedMentions = await confirmMentionsFn(pendingMentionTargets);
    }

    if (approvedMentions) {
      const sentMentionsPath = getSentMentionsPath(dir);
      const sentState = await loadSentMentionsState(sentMentionsPath);

      for (const target of pendingMentionTargets) {
        try {
          const mentionResult = await sendMention({
            dir,
            targetNodeUrl: target.normalizedUrl,
            kind: "follow",
            ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
          });
          mentionsSent.push(target.normalizedUrl);
          sentState.sent[target.normalizedUrl] = {
            sentAt: now.toISOString(),
            kind: "follow",
            mentionId: mentionResult.mention.id,
          };
          await saveSentMentionsState(sentMentionsPath, sentState);
          options.stdout?.(
            `  [ok] Sent follow mention to ${target.normalizedUrl} (${mentionResult.mention.id}${
              mentionResult.challengeSolved ? ", hashcash solved" : ""
            })`,
          );
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          mentionsFailed.push({ url: target.normalizedUrl, error: errorMessage });
          options.stdout?.(
            `  [warn] Failed to send follow mention to ${target.normalizedUrl}: ${errorMessage}`,
          );
        }
      }
    } else {
      mentionsSkipped = true;
    }
  }

  return {
    summary,
    formattedSummary,
    deployed: true,
    aborted: false,
    dryRun: false,
    statePath,
    ...(deployedCommit !== undefined ? { deployedCommit } : {}),
    ...(buildResult !== undefined ? { buildResult } : {}),
    ...(pendingMentionTargets.length > 0 ? { pendingMentionTargets } : {}),
    ...(mentionsSent.length > 0 ? { mentionsSent } : {}),
    ...(mentionsFailed.length > 0 ? { mentionsFailed } : {}),
    ...(mentionsSkipped ? { mentionsSkipped: true } : {}),
  };
}
