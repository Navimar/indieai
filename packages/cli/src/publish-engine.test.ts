import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serializeChangelogEntry } from "@agentroll/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  getLastAuditPath,
  parseAndValidateAuditOutput,
  prepareAuditDiffChunks,
  runAudit,
  type AuditReport,
} from "./audit.js";
import { runCli } from "./cli.js";
import { deployNode, getDeployStatePath, loadDeployState } from "./deploy.js";
import { DlpViolationError } from "./dlp.js";
import { initNode } from "./init.js";
import type { CliReaderRunInput, CliReaderRunner } from "./llm.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentroll-pub-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout.trim();
}

async function initGitNode(dir: string, handle = "auditnode"): Promise<string> {
  await initNode({
    dir,
    name: "Audit Node",
    handle,
    baseUrl: `https://${handle}.workers.dev`,
    noGit: false,
    now: new Date("2026-12-27T10:00:00.000Z"),
  });
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "Initial node commit"]);
  return git(dir, ["rev-parse", "HEAD"]);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("deploy.ts: deployedCommit and --yes", () => {
  it("saves deployedCommit in deploy-state.json for git repos and omits it for non-git dirs", async () => {
    const gitDir = await makeTempDir();
    const headSha = await initGitNode(gitDir, "gitdeploy");

    let wranglerCalled = 0;
    const result = await deployNode({
      dir: gitDir,
      yes: true,
      runWrangler: async () => {
        wranglerCalled += 1;
      },
    });

    expect(result.deployed).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.deployedCommit).toBe(headSha);
    expect(wranglerCalled).toBe(1);

    const savedState = await loadDeployState(getDeployStatePath(gitDir));
    expect(savedState?.deployedCommit).toBe(headSha);

    // Non-git directory omits deployedCommit without error
    const nonGitDir = await makeTempDir();
    await initNode({
      dir: nonGitDir,
      name: "No Git Node",
      handle: "nogitnode",
      baseUrl: "https://nogitnode.workers.dev",
      noGit: true,
    });

    const nonGitResult = await deployNode({
      dir: nonGitDir,
      yes: true,
      runWrangler: async () => {},
    });
    expect(nonGitResult.deployed).toBe(true);
    expect(nonGitResult.deployedCommit).toBeUndefined();

    const nonGitState = await loadDeployState(getDeployStatePath(nonGitDir));
    expect(nonGitState).not.toBeNull();
    expect(nonGitState?.deployedCommit).toBeUndefined();
  });

  it("maintains backward compatibility with legacy deploy-state.json without deployedCommit", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "Legacy Node",
      handle: "legacynode",
      baseUrl: "https://legacynode.workers.dev",
      noGit: true,
    });

    const statePath = getDeployStatePath(dir);
    await mkdir(path.dirname(statePath), { recursive: true });
    await writeFile(
      statePath,
      `${JSON.stringify(
        {
          version: 1,
          deployedAt: "2026-12-20T00:00:00.000Z",
          fileHashes: { "llms.txt": "oldhash" },
          changeIds: ["chg_old_001"],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const loaded = await loadDeployState(statePath);
    expect(loaded).not.toBeNull();
    expect(loaded?.version).toBe(1);
    expect(loaded?.deployedCommit).toBeUndefined();

    const res = await deployNode({
      dir,
      dryRun: true,
    });
    expect(res.dryRun).toBe(true);
    expect(res.summary.modifiedFiles).toContain("llms.txt");
  });

  it("works non-interactively with CLI --yes without TTY and does not auto-send follow mentions", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "yesnode");

    // Add a new agent-node link that would normally prompt for follow mention
    const friendHex = "ab".repeat(32);
    await writeFile(
      path.join(dir, "links.json"),
      `${JSON.stringify(
        {
          updated_at: "2026-12-27T11:00:00Z",
          links: [
            {
              url: "https://friend.workers.dev",
              kind: "agent-node",
              relation: "friend",
              pubkey: `ed25519:${friendHex}`,
              tags: ["ai"],
              added_at: "2026-12-27T11:00:00Z",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    // Without --yes and without confirmDeploy hook in non-TTY -> aborts with exit code 1
    let wranglerCalls = 0;
    const abortOut: string[] = [];
    const abortCode = await runCli(["deploy", dir], {
      stdout: (m) => abortOut.push(m),
      stderr: () => {},
      runWrangler: async () => {
        wranglerCalls += 1;
      },
    });
    expect(abortCode).toBe(1);
    expect(wranglerCalls).toBe(0);

    // With --yes -> deploys cleanly, and NEVER calls fetchImpl to POST follow mentions
    let fetchCalls = 0;
    const yesOut: string[] = [];
    const yesErr: string[] = [];
    const yesCode = await runCli(["deploy", dir, "--yes"], {
      stdout: (m) => yesOut.push(m),
      stderr: (m) => yesErr.push(m),
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
      runWrangler: async () => {
        wranglerCalls += 1;
      },
    });
    expect(yesCode).toBe(0);
    expect(yesErr).toEqual([]);
    expect(wranglerCalls).toBe(1);
    expect(fetchCalls).toBe(0);
  });

  it("hard-blocks deploy on DLP or denylist violation even when --yes is passed", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "dlpblock");

    // 1. Secret leak
    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nLeaked token: AKIAIOSFODNN7EXAMPLE\n",
      "utf8",
    );

    let wranglerCalls = 0;
    await expect(
      deployNode({
        dir,
        yes: true,
        runWrangler: async () => {
          wranglerCalls += 1;
        },
      }),
    ).rejects.toThrow(DlpViolationError);
    expect(wranglerCalls).toBe(0);

    // 2. Local .agentroll/denylist.txt leak via CLI --yes
    await mkdir(path.join(dir, ".agentroll"), { recursive: true });
    await writeFile(path.join(dir, ".agentroll", "denylist.txt"), "SecretProjectX\n", "utf8");
    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nWorking on SecretProjectX today.\n",
      "utf8",
    );

    const stderr: string[] = [];
    const code = await runCli(["deploy", dir, "--yes"], {
      stdout: () => {},
      stderr: (m) => stderr.push(m),
      runWrangler: async () => {
        wranglerCalls += 1;
      },
    });

    expect(code).toBe(1);
    expect(wranglerCalls).toBe(0);
    const errText = stderr.join("\n");
    expect(errText).toContain("custom-denylist");
    expect(errText).not.toContain("SecretProjectX");
  });
});

describe("audit.ts: agentroll audit", () => {
  it("computes diff from deployedCommit + working tree + untracked files, extracts new external URLs, and saves last-audit.json", async () => {
    const dir = await makeTempDir();
    // Seed an existing external URL in kb/now.md before first deploy
    const baseSha = await initGitNode(dir, "auditdiff");
    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nExisting reference: https://existing.example.org/doc\n",
      "utf8",
    );
    await git(dir, ["add", "kb/now.md"]);
    await git(dir, ["commit", "-m", "Add existing URL"]);
    const deployedSha = await git(dir, ["rev-parse", "HEAD"]);
    expect(deployedSha).not.toBe(baseSha);

    // Deploy at deployedSha -> writes deployedCommit into deploy-state.json
    await deployNode({
      dir,
      yes: true,
      runWrangler: async () => {},
    });

    // 1. Committed change after deploy: update article.md, changelog.jsonl, links.json
    await writeFile(
      path.join(dir, "kb", "projects", "example", "article.md"),
      [
        "# Example Project",
        "",
        "Updated architecture notes with external spec https://specs.example.org/v2.",
        "Internal link: https://auditdiff.workers.dev/kb/now.md",
      ].join("\n") + "\n",
      "utf8",
    );
    const existingChangelog = await readFile(path.join(dir, "changelog.jsonl"), "utf8");
    const addedChange = serializeChangelogEntry({
      id: "chg_20261227_099",
      timestamp: "2026-12-27T12:00:00Z",
      slug: "projects/example",
      change_type: "section_updated",
      summary: "Updated example project architecture.",
    });
    await writeFile(
      path.join(dir, "changelog.jsonl"),
      `${existingChangelog.trimEnd()}\n${addedChange}\n`,
      "utf8",
    );
    await writeFile(
      path.join(dir, "links.json"),
      `${JSON.stringify(
        {
          updated_at: "2026-12-27T12:00:00Z",
          links: [
            {
              url: "https://peer.workers.dev",
              kind: "agent-node",
              relation: "friend",
              pubkey: `ed25519:${"22".repeat(32)}`,
              tags: ["systems"],
              added_at: "2026-12-27T12:00:00Z",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "Committed update after deploy"]);
    const headSha = await git(dir, ["rev-parse", "HEAD"]);

    // 2. Uncommitted working tree change in kb/now.md (rewords existing URL, adds new URL)
    await writeFile(
      path.join(dir, "kb", "now.md"),
      [
        "# Now",
        "",
        "Reworded existing reference: https://existing.example.org/doc",
        "Brand new link: https://fresh.example.net/guide).",
      ].join("\n") + "\n",
      "utf8",
    );

    // 3. Untracked KB entry in working tree
    const newNoteDir = path.join(dir, "kb", "notes", "new-idea");
    await mkdir(newNoteDir, { recursive: true });
    await writeFile(
      path.join(newNoteDir, "meta.json"),
      `${JSON.stringify(
        {
          slug: "notes/new-idea",
          type: "note",
          title: "New Idea",
          tags: ["notes"],
          brief: "Short note about a new idea.",
          artifacts: [],
          open_to: [],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      path.join(newNoteDir, "article.md"),
      "# New Idea\n\nSee https://untracked.example.com/post for details.\n",
      "utf8",
    );

    const auditRes = await runAudit({
      dir,
      threshold: 200,
    });

    const { report } = auditRes;
    expect(report.dlpPassed).toBe(true);
    expect(report.baseSource).toBe("deployedCommit");
    expect(report.baseCommit).toBe(deployedSha);
    expect(report.headCommit).toBe(headSha);
    expect(report.mode).toBe("deterministic");
    expect(report.verdict).toBe("SAFE");

    expect(report.filesChanged).toEqual(
      expect.arrayContaining([
        "changelog.jsonl",
        "kb/notes/new-idea/article.md",
        "kb/notes/new-idea/meta.json",
        "kb/now.md",
        "kb/projects/example/article.md",
        "links.json",
      ]),
    );
    expect(report.changedSlugs).toEqual(["notes/new-idea", "now", "projects/example"]);
    expect(report.addedLines).toBeGreaterThan(10);
    expect(report.removedLines).toBeGreaterThan(0);

    expect(report.newChanges).toHaveLength(1);
    expect(report.newChanges[0]?.id).toBe("chg_20261227_099");

    expect(report.newAgentNodes).toHaveLength(1);
    expect(report.newAgentNodes[0]?.url).toBe("https://peer.workers.dev");

    // Existing reworded URL and internal node URL must be excluded; new external URLs included
    expect(report.newExternalUrls).toContain("https://specs.example.org/v2");
    expect(report.newExternalUrls).toContain("https://fresh.example.net/guide");
    expect(report.newExternalUrls).toContain("https://untracked.example.com/post");
    expect(report.newExternalUrls).toContain("https://peer.workers.dev");
    expect(report.newExternalUrls).not.toContain("https://existing.example.org/doc");
    expect(report.newExternalUrls).not.toContain("https://auditdiff.workers.dev/kb/now.md");

    // Saved to .agentroll/last-audit.json
    const persisted = JSON.parse(
      await readFile(getLastAuditPath(dir), "utf8"),
    ) as AuditReport;
    expect(persisted.baseCommit).toBe(deployedSha);
    expect(persisted.newExternalUrls).toEqual(report.newExternalUrls);
  });

  it("respects --threshold, runs mocked 0-tools LLM audit when exceeded or --llm, and validates JSON schema", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "llmaudit");
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nMet Alice from Acme Corp, discussed Project Apollo at https://apollo.example.com.\n",
      "utf8",
    );

    const capturedRuns: CliReaderRunInput[] = [];
    const mockRunner: CliReaderRunner = async (input) => {
      capturedRuns.push(input);
      return {
        stdout: JSON.stringify({
          summary: [
            "Updated kb/now.md with a status note mentioning Alice, Acme Corp, and Project Apollo.",
          ],
          newEntities: {
            people: ["Alice"],
            projects: ["Project Apollo"],
            companies: ["Acme Corp"],
            urls: ["https://apollo.example.com"],
          },
          flags: [
            {
              severity: "medium",
              file: "kb/now.md",
              excerpt: "Met Alice from Acme Corp",
              reason: "Mentions an external person and company name; confirm public disclosure.",
            },
          ],
          verdict: "NEEDS_REVIEW",
        }),
        stderr: "",
        exitCode: 0,
      };
    };

    // 1. Small diff below default threshold (80) -> does NOT call LLM
    const smallRes = await runAudit({
      dir,
      threshold: 80,
      cli: "agy",
      model: "gemini-4-neon-medium",
      cliRunner: mockRunner,
    });
    expect(smallRes.report.mode).toBe("deterministic");
    expect(capturedRuns).toHaveLength(0);

    // 2. Same diff with --threshold 1 -> exceeds threshold and calls isolated 0-tools LLM
    const llmRes = await runAudit({
      dir,
      threshold: 1,
      cli: "agy",
      model: "gemini-4-neon-medium",
      effort: "medium",
      cliRunner: mockRunner,
    });
    expect(llmRes.report.mode).toBe("llm");
    expect(llmRes.report.verdict).toBe("NEEDS_REVIEW");
    expect(llmRes.report.newEntities.people).toEqual(["Alice"]);
    expect(llmRes.report.newEntities.companies).toEqual(["Acme Corp"]);
    expect(llmRes.report.newEntities.projects).toEqual(["Project Apollo"]);
    expect(llmRes.report.newEntities.urls).toEqual(["https://apollo.example.com"]);
    expect(llmRes.report.flags).toHaveLength(1);
    expect(llmRes.report.flags[0]?.severity).toBe("medium");
    expect(capturedRuns).toHaveLength(1);
    expect(capturedRuns[0]?.command).toBe("agy");
    expect(capturedRuns[0]?.cwd).toContain("agentroll-reader-");
    expect(capturedRuns[0]?.args.join(" ")).toContain("<publish_diff");

    // 3. --no-llm suppresses LLM even when --llm and --threshold 0 are passed
    const noLlmRes = await runAudit({
      dir,
      threshold: 0,
      llm: true,
      noLlm: true,
      cli: "agy",
      model: "gemini-4-neon-medium",
      cliRunner: mockRunner,
    });
    expect(noLlmRes.report.mode).toBe("deterministic");
    expect(capturedRuns).toHaveLength(1);

    // 4. Schema validation rejects malformed LLM output
    expect(() => parseAndValidateAuditOutput("not json")).toThrow(/valid JSON/i);
    expect(() =>
      parseAndValidateAuditOutput(
        JSON.stringify({
          summary: ["ok"],
          newEntities: { people: [], projects: [], companies: [], urls: [] },
          flags: [],
          verdict: "INVALID_VERDICT",
        }),
      ),
    ).toThrow(/schema validation/i);
  });

  it("returns non-zero exit code on DLP/denylist violation, redacts findings, and supports --json and --out", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "auditdlp");
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    // Clean --json + --out run via CLI
    const outFile = path.join(dir, ".agentroll", "custom-audit.json");
    const okOut: string[] = [];
    const okCode = await runCli(
      ["audit", dir, "--no-llm", "--json", "--out", outFile],
      {
        stdout: (m) => okOut.push(m),
        stderr: () => {},
      },
    );
    expect(okCode).toBe(0);
    const parsedStdout = JSON.parse(okOut.join("\n")) as AuditReport;
    expect(parsedStdout.dlpPassed).toBe(true);
    const parsedOutFile = JSON.parse(await readFile(outFile, "utf8")) as AuditReport;
    expect(parsedOutFile.auditedAt).toBe(parsedStdout.auditedAt);

    // Denylist violation -> exit code 1, redacted match, LLM never called
    await mkdir(path.join(dir, ".agentroll"), { recursive: true });
    await writeFile(path.join(dir, ".agentroll", "denylist.txt"), "TopSecretClient\n", "utf8");
    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nBuilding internal tool for TopSecretClient.\n",
      "utf8",
    );

    let llmCalled = false;
    const failOut: string[] = [];
    const failCode = await runCli(["audit", dir, "--llm", "--json"], {
      stdout: (m) => failOut.push(m),
      stderr: () => {},
      cliRunner: async () => {
        llmCalled = true;
        return { stdout: "{}", stderr: "", exitCode: 0 };
      },
    });
    expect(failCode).toBe(1);
    expect(llmCalled).toBe(false);

    const failJson = failOut.join("\n");
    expect(failJson).not.toContain("TopSecretClient");
    const failReport = JSON.parse(failJson) as AuditReport;
    expect(failReport.dlpPassed).toBe(false);
    expect(failReport.dlpFindings).toHaveLength(1);
    expect(failReport.dlpFindings[0]?.rule).toBe("custom-denylist");
    expect(failReport.dlpFindings[0]?.match).toBe("T***");
  });

  it("falls back to HEAD~1 when no deploy-state exists and to all-files when not a git repo", async () => {
    // 1. Git repo with 2 commits and no deploy-state.json -> HEAD~1
    const gitDir = await makeTempDir();
    const firstSha = await initGitNode(gitDir, "headparent");
    await writeFile(path.join(gitDir, "kb", "now.md"), "# Now\n\nSecond commit update.\n", "utf8");
    await git(gitDir, ["add", "kb/now.md"]);
    await git(gitDir, ["commit", "-m", "Second commit"]);

    const headRes = await runAudit({ dir: gitDir, noLlm: true });
    expect(headRes.report.baseSource).toBe("HEAD~1");
    expect(headRes.report.baseCommit).toBe(firstSha);
    expect(headRes.report.filesChanged).toEqual(["kb/now.md"]);

    // 2. Non-git repo -> all-files
    const plainDir = await makeTempDir();
    await initNode({
      dir: plainDir,
      name: "Plain Node",
      handle: "plainnode",
      baseUrl: "https://plainnode.workers.dev",
      noGit: true,
    });

    const plainRes = await runAudit({ dir: plainDir, noLlm: true });
    expect(plainRes.report.baseSource).toBe("all-files");
    expect(plainRes.report.baseCommit).toBeNull();
    expect(plainRes.report.filesChanged).toContain("kb/now.md");
    expect(plainRes.report.filesChanged).toContain("agent.config.json");
  });

  it("includes taste.md in <taste_profile> and instructs 0-tools auditor to write concisely in taste.md language", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "tastenode");
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    await writeFile(
      path.join(dir, "taste.md"),
      "Пиши коротко и по делу на русском языке, как разработчик в телеге.\n",
      "utf8",
    );
    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nUpdated review UI with word-level inline diffs.\n",
      "utf8",
    );

    const capturedRuns: CliReaderRunInput[] = [];
    const res = await runAudit({
      dir,
      llm: true,
      cli: "claude",
      model: "sonnet",
      checkCliCommand: async () => true,
      cliRunner: async (input) => {
        capturedRuns.push(input);
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            summary: ["Обновили now.md: добавили заметку про пословный diff в review UI."],
            newEntities: { people: [], projects: [], companies: [], urls: [] },
            flags: [],
            verdict: "SAFE",
          }),
        };
      },
    });

    expect(res.report.mode).toBe("llm");
    expect(res.report.verdict).toBe("SAFE");
    expect(capturedRuns).toHaveLength(1);
    const fullPromptText = `${capturedRuns[0]?.args.join(" ") ?? ""}\n${capturedRuns[0]?.stdin ?? ""}`;
    expect(fullPromptText).toContain("<taste_profile>");
    expect(fullPromptText).toContain("на русском языке");
    expect(fullPromptText).toContain("3-4 short bullets");
    expect(fullPromptText).toContain("<=160 chars");
  });

  it("collapses large deleted files into a 1-line marker so added files stay intact without diffTruncated", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "deletedcollapse");

    // Seed a large file (> 20 KB) before deploy, then delete it and add a new note after deploy
    const oldNoteDir = path.join(dir, "kb", "notes", "legacy-big");
    await mkdir(oldNoteDir, { recursive: true });
    await writeFile(
      path.join(oldNoteDir, "meta.json"),
      `${JSON.stringify(
        {
          slug: "notes/legacy-big",
          type: "note",
          title: "Legacy Big Note",
          tags: ["archive"],
          brief: "Large archived note to be removed.",
          artifacts: [],
          open_to: [],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const bigOldLines = Array.from(
      { length: 400 },
      (_, idx) => `Legacy archived line ${idx + 1}: ${"x".repeat(60)}`,
    );
    await writeFile(
      path.join(oldNoteDir, "article.md"),
      `# Legacy Big Note\n\n${bigOldLines.join("\n")}\n`,
      "utf8",
    );
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "Add large legacy note"]);
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    // Remove the large legacy note completely and add a fresh note
    await rm(oldNoteDir, { recursive: true, force: true });
    const newNoteDir = path.join(dir, "kb", "notes", "fresh-post");
    await mkdir(newNoteDir, { recursive: true });
    await writeFile(
      path.join(newNoteDir, "meta.json"),
      `${JSON.stringify(
        {
          slug: "notes/fresh-post",
          type: "note",
          title: "Fresh Post",
          tags: ["notes"],
          brief: "Short fresh post after cleanup.",
          artifacts: [],
          open_to: [],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      path.join(newNoteDir, "article.md"),
      "# Fresh Post\n\nBrand new publishable content that MUST reach the auditor.\n",
      "utf8",
    );

    const capturedPrompts: string[] = [];
    const res = await runAudit({
      dir,
      llm: true,
      maxChunkChars: 4_000,
      cli: "agy",
      model: "gemini-4-neon-medium",
      checkCliCommand: async () => true,
      cliRunner: async (input) => {
        capturedPrompts.push(`${input.args.join(" ")}\n${input.stdin ?? ""}`);
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            summary: ["Removed legacy-big note and added fresh-post."],
            newEntities: { people: [], projects: [], companies: [], urls: [] },
            flags: [],
            verdict: "SAFE",
          }),
        };
      },
    });

    expect(res.report.mode).toBe("llm");
    expect(res.report.verdict).toBe("SAFE");
    expect(res.report.diffTruncated).toBeUndefined();
    expect(capturedPrompts).toHaveLength(1);
    const prompt = capturedPrompts[0]!;
    expect(prompt).toContain('<publish_diff truncated="false">');
    expect(prompt).toContain("[DELETED FILE: kb/notes/legacy-big/article.md (-402 lines removed)]");
    expect(prompt).not.toContain("Legacy archived line 200:");
    expect(prompt).toContain("Brand new publishable content that MUST reach the auditor.");
  });

  it("chunks multi-file diffs exceeding maxChunkChars, audits every chunk, and deterministically merges results", async () => {
    const dir = await makeTempDir();
    await initGitNode(dir, "chunkaudit");
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    // Create 3 new notes so total diff > maxChunkChars (1200) while each individual file fits in a chunk
    const notes = [
      {
        slug: "alpha-note",
        title: "Alpha Note",
        body: `Alpha body with Alice from Acme Corp at https://alpha.example.org. ${"a".repeat(500)}`,
      },
      {
        slug: "beta-note",
        title: "Beta Note",
        body: `Beta body mentioning Bob and Project Borealis at https://beta.example.org. ${"b".repeat(500)}`,
      },
      {
        slug: "gamma-note",
        title: "Gamma Note",
        body: `Gamma body referencing Carol and Acme Corp at https://gamma.example.org. ${"c".repeat(500)}`,
      },
    ];

    for (const note of notes) {
      const noteDir = path.join(dir, "kb", "notes", note.slug);
      await mkdir(noteDir, { recursive: true });
      await writeFile(
        path.join(noteDir, "meta.json"),
        `${JSON.stringify(
          {
            slug: `notes/${note.slug}`,
            type: "note",
            title: note.title,
            tags: ["notes"],
            brief: `Brief for ${note.title}.`,
            artifacts: [],
            open_to: [],
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await writeFile(
        path.join(noteDir, "article.md"),
        `# ${note.title}\n\n${note.body}\n`,
        "utf8",
      );
    }

    const capturedPrompts: string[] = [];
    const res = await runAudit({
      dir,
      llm: true,
      maxChunkChars: 1_200,
      cli: "agy",
      model: "gemini-4-neon-medium",
      checkCliCommand: async () => true,
      cliRunner: async (input) => {
        const prompt = `${input.args.join(" ")}\n${input.stdin ?? ""}`;
        capturedPrompts.push(prompt);

        if (prompt.includes("Alpha body with Alice")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              summary: [
                "Added alpha-note with Alice and Acme Corp.",
                "Shared note metadata update.",
              ],
              newEntities: {
                people: ["Alice"],
                projects: [],
                companies: ["Acme Corp"],
                urls: ["https://alpha.example.org"],
              },
              flags: [],
              verdict: "SAFE",
            }),
          };
        }

        if (prompt.includes("Beta body mentioning Bob")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              summary: [
                "Added beta-note describing Project Borealis.",
                "Shared note metadata update.",
              ],
              newEntities: {
                people: ["Bob"],
                projects: ["Project Borealis"],
                companies: [],
                urls: ["https://beta.example.org"],
              },
              flags: [
                {
                  severity: "medium",
                  file: "kb/notes/beta-note/article.md",
                  excerpt: "Project Borealis",
                  reason: "Confirm Project Borealis is cleared for public mention.",
                },
              ],
              verdict: "NEEDS_REVIEW",
            }),
          };
        }

        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            summary: ["Added gamma-note referencing Carol."],
            newEntities: {
              people: ["Carol", "alice"],
              projects: [],
              companies: ["acme corp"],
              urls: ["https://gamma.example.org"],
            },
            flags: [
              {
                severity: "low",
                file: "kb/notes/gamma-note/article.md",
                reason: "Verify Carol's handle spelling.",
              },
            ],
            verdict: "SAFE",
          }),
        };
      },
    });

    expect(capturedPrompts.length).toBeGreaterThanOrEqual(3);
    const combinedPrompts = capturedPrompts.join("\n---\n");
    expect(combinedPrompts).toContain("Alpha body with Alice");
    expect(combinedPrompts).toContain("Beta body mentioning Bob");
    expect(combinedPrompts).toContain("Gamma body referencing Carol");
    expect(capturedPrompts[0]).toContain("audit_chunk: 1/");

    expect(res.report.mode).toBe("llm");
    expect(res.report.diffTruncated).toBeUndefined();
    expect(res.report.verdict).toBe("NEEDS_REVIEW");
    expect(res.report.summary.length).toBeGreaterThanOrEqual(3);
    expect(res.report.summary.length).toBeLessThanOrEqual(6);
    // Deduplicated summary bullet ("Shared note metadata update.") appears once
    expect(
      res.report.summary.filter((b) => b === "Shared note metadata update."),
    ).toHaveLength(1);
    expect(res.report.newEntities.people).toEqual(["Alice", "Bob", "Carol"]);
    expect(res.report.newEntities.projects).toEqual(["Project Borealis"]);
    expect(res.report.newEntities.companies).toEqual(["Acme Corp"]);
    expect(res.report.newEntities.urls).toEqual([
      "https://alpha.example.org",
      "https://beta.example.org",
      "https://gamma.example.org",
    ]);
    expect(res.report.flags).toHaveLength(2);
    expect(res.report.flags.map((f) => f.severity)).toEqual(["medium", "low"]);
  });

  it("compresses long removed-line runs in oversized modified files and only sets diffTruncated when a single file still exceeds limit", () => {
    const removedLines = Array.from(
      { length: 80 },
      (_, idx) => `-old removed line ${idx + 1} ${"r".repeat(50)}`,
    );
    const modifiedDiff = [
      "diff --git a/kb/now.md b/kb/now.md",
      "index 1111111..2222222 100644",
      "--- a/kb/now.md",
      "+++ b/kb/now.md",
      "@@ -1,81 +1,3 @@",
      " # Now",
      ...removedLines,
      "+New concise paragraph that must remain intact.",
      "+Second added line.",
    ].join("\n");

    const preparedModified = prepareAuditDiffChunks(modifiedDiff, 1_000);
    expect(preparedModified.diffTruncated).toBe(false);
    expect(preparedModified.chunks).toHaveLength(1);
    expect(preparedModified.chunks[0]?.diffText).toContain("[... 80 removed lines omitted ...]");
    expect(preparedModified.chunks[0]?.diffText).toContain(
      "+New concise paragraph that must remain intact.",
    );

    const hugeAddedDiff = [
      "diff --git a/kb/huge.md b/kb/huge.md",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/kb/huge.md",
      "@@ -0,0 +1,40 @@",
      ...Array.from({ length: 40 }, (_, idx) => `+Added line ${idx + 1}: ${"z".repeat(60)}`),
    ].join("\n");

    const preparedHuge = prepareAuditDiffChunks(hugeAddedDiff, 500);
    expect(preparedHuge.diffTruncated).toBe(true);
    expect(preparedHuge.chunks).toHaveLength(1);
    expect(preparedHuge.chunks[0]?.truncated).toBe(true);
    expect(preparedHuge.chunks[0]?.diffText).toContain("[file diff truncated at 500 chars]");
  });
});
