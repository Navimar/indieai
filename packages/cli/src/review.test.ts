import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { serializeChangelogEntry } from "@agentroll/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { deployNode } from "./deploy.js";
import { DENYLIST_REL_PATH } from "./dlp.js";
import { initNode } from "./init.js";
import type { CliReaderRunner } from "./llm.js";
import {
  computeTokenSimilarity,
  diffMarkdownBlocks,
  getLastReviewPath,
  pairModifiedMarkdownBlocks,
  parseMarkdownBlocks,
  renderMarkdownDocumentDiff,
  renderWordLevelDiffHtml,
  runReview,
  type LastReviewRecord,
  type ReviewServerInfo,
} from "./review.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentroll-review-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Review Test",
      GIT_AUTHOR_EMAIL: "review@example.com",
      GIT_COMMITTER_NAME: "Review Test",
      GIT_COMMITTER_EMAIL: "review@example.com",
    },
  });
  return stdout.trim();
}

async function initDeployedGitNode(dir: string, handle = "revnode"): Promise<string> {
  await initNode({
    dir,
    name: "Review Node",
    handle,
    baseUrl: `https://${handle}.workers.dev`,
    noGit: false,
    now: new Date("2026-12-27T10:00:00.000Z"),
  });
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "Initial node"]);
  await deployNode({
    dir,
    yes: true,
    runWrangler: async () => {},
  });
  return git(dir, ["rev-parse", "HEAD"]);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("review.ts: Markdown block diff and --html snapshot", () => {
  it("computes block-level Markdown diff (added green bar, removed strikethrough, unchanged)", () => {
    const baseMd = [
      "# Overview",
      "",
      "First unchanged paragraph.",
      "",
      "Old paragraph that was removed.",
      "",
      "- Keep bullet",
      "- Drop bullet",
    ].join("\n");

    const currMd = [
      "# Overview",
      "",
      "First unchanged paragraph.",
      "",
      "Brand new paragraph added here.",
      "",
      "- Keep bullet",
      "- Fresh new bullet",
    ].join("\n");

    const diff = diffMarkdownBlocks(parseMarkdownBlocks(baseMd), parseMarkdownBlocks(currMd));
    expect(diff.some((d) => d.status === "added" && d.block.raw.includes("Brand new paragraph"))).toBe(true);
    expect(diff.some((d) => d.status === "removed" && d.block.raw.includes("Old paragraph"))).toBe(true);
    expect(diff.some((d) => d.status === "added" && d.block.raw.includes("Fresh new bullet"))).toBe(true);
    expect(diff.some((d) => d.status === "removed" && d.block.raw.includes("Drop bullet"))).toBe(true);
    expect(diff.some((d) => d.status === "unchanged" && d.block.raw.includes("Keep bullet"))).toBe(true);

    const rendered = renderMarkdownDocumentDiff(baseMd, currMd);
    expect(rendered.diffHtml).toContain("diff-added");
    expect(rendered.diffHtml).toContain("diff-removed");
    expect(rendered.diffHtml).toContain("Old paragraph that was removed.");
    expect(rendered.cleanHtml).toContain("Brand new paragraph added here.");
    expect(rendered.cleanHtml).not.toContain("Old paragraph that was removed.");
  });

  it("generates self-contained offline --html snapshot with L0/L1/L2 diff, XSS escaping, and deferred outgoing preview", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "htmlnode");

    // Update kb/now.md (paragraph replaced + XSS payload)
    await writeFile(
      path.join(dir, "kb", "now.md"),
      [
        "# Now",
        "",
        "Shipping review UI with <script>alert('xss-now')</script> and [trap](javascript:alert(1)).",
        "",
        "- Safe link [Docs](https://example.org/docs)",
      ].join("\n"),
      "utf8",
    );

    // Add a new KB entry with L0 meta.json, L1 article.md, L2 full/index.md
    const entryDir = path.join(dir, "kb", "projects", "editor-desk");
    await mkdir(path.join(entryDir, "full"), { recursive: true });
    await writeFile(
      path.join(entryDir, "meta.json"),
      `${JSON.stringify(
        {
          slug: "projects/editor-desk",
          type: "project",
          title: 'Editor Desk <img src=x onerror="alert(1)">',
          tags: ["review", "cli"],
          brief: "Fast pre-publish editorial review screen with 0 external CDN deps.",
          artifacts: [
            {
              kind: "repo",
              label: "Repository",
              url: "https://github.com/example/editor-desk",
            },
          ],
          open_to: ["UX feedback"],
          updated_at: "2026-12-28T10:00:00Z",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await writeFile(
      path.join(entryDir, "article.md"),
      "# Editor Desk\n\nNew L1 overview paragraph.\n",
      "utf8",
    );
    await writeFile(
      path.join(entryDir, "full", "index.md"),
      "# Architecture\n\nDeep-dive L2 chapter content.\n",
      "utf8",
    );

    // Append a new changelog entry
    const changelogPath = path.join(dir, "changelog.jsonl");
    const existingLog = await readFile(changelogPath, "utf8");
    await writeFile(
      changelogPath,
      `${existingLog}${serializeChangelogEntry({
        id: "chg_20261228_001",
        timestamp: "2026-12-28T10:00:00Z",
        slug: "projects/editor-desk",
        change_type: "section_added",
        summary: "Added Editor Desk project writeup.",
      })}\n`,
      "utf8",
    );

    const mockCliRunner: CliReaderRunner = async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        summary: [
          "Added Editor Desk project (L0/L1/L2) and updated now.md.",
          "Contains literal <script>alert('summary')</script> text.",
        ],
        newEntities: {
          people: ["Alice <script>alert(2)</script>"],
          companies: ["Acme Corp"],
          projects: ["Editor Desk"],
          urls: ["https://example.org/docs"],
        },
        flags: [
          {
            severity: "medium",
            file: "kb/projects/editor-desk/article.md",
            excerpt: "New L1 overview paragraph.",
            reason: "Double-check wording before publishing.",
          },
        ],
        verdict: "NEEDS_REVIEW",
      }),
    });

    const outHtml = path.join(dir, "snapshot", "review.html");
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const code = await runCli(
      [
        "review",
        dir,
        "--llm",
        "--cli",
        "claude",
        "--model",
        "sonnet",
        "--html",
        outHtml,
        "--comment-node",
        "https://friend.workers.dev",
        "--comment-slug",
        "projects/context",
        "--comment-body",
        "Published a follow-up <script>alert('comment')</script>!",
        "--mention-node",
        "https://friend.workers.dev",
        "--mention-kind",
        "reply",
        "--mention-note",
        "Replied in projects/editor-desk",
      ],
      {
        stdout: (m) => stdoutLines.push(m),
        stderr: (m) => stderrLines.push(m),
        cliRunner: mockCliRunner,
        checkCliCommand: async () => true,
      },
    );

    expect(code).toBe(0);
    expect(stdoutLines.join("\n")).toContain(outHtml);

    const html = await readFile(outHtml, "utf8");
    expect(html).toContain("offline snapshot");
    expect(html).toContain("Только изменения");
    expect(html).toContain("Вся страница");
    expect(html).toContain("Что ещё уйдёт наружу");
    expect(html).toContain("diff-added");
    expect(html).toContain("kb/projects/editor-desk/meta.json");
    expect(html).toContain("kb/projects/editor-desk/article.md");
    expect(html).toContain("kb/projects/editor-desk/full/index.md");
    expect(html).toContain("Acme Corp");
    expect(html).toContain("chg_20261228_001");
    expect(html).toContain("https://friend.workers.dev");
    expect(html).toContain("Replied in projects/editor-desk");
    expect(html).toContain('data-jump-file="kb/projects/editor-desk/article.md"');
    // 2 content sections (now.md + editor-desk) -> horizontal section tabs, no heavy sidebar
    expect(html).toContain('class="section-tabs"');
    expect(html).not.toContain('class="sidebar"');

    // Strict XSS verification: no unescaped script/event handlers/javascript: URLs
    expect(html).not.toContain("<script>alert(");
    expect(html).not.toContain('onerror="alert(1)"');
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain("&lt;script&gt;alert(&#39;xss-now&#39;)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("redacts DLP/secret violations completely in --html without leaking raw secrets", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "secretnode");

    const fakeGithubPat = "ghp_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
    const fakeCredUrl = "https://dbadmin:UltraSecretPass987@db.internal.corp/prod";

    await writeFile(
      path.join(dir, "kb", "now.md"),
      `# Now\n\nAccidental token ${fakeGithubPat} and ${fakeCredUrl}\n`,
      "utf8",
    );

    const outHtml = path.join(dir, "blocked-review.html");
    const result = await runReview({
      dir,
      noLlm: true,
      htmlPath: outHtml,
    });

    expect(result.decision).toBe("HTML_GENERATED");
    expect(result.exitCode).toBe(0);
    expect(result.report.dlpPassed).toBe(false);

    const html = await readFile(outHtml, "utf8");
    expect(html).toContain("BLOCKED");
    expect(html).toContain("Содержимое скрыто");
    // Raw secrets MUST NEVER appear in generated HTML
    expect(html).not.toContain(fakeGithubPat);
    expect(html).not.toContain("UltraSecretPass987");
    expect(html).not.toContain(fakeCredUrl);
  });

  it("renders word-level inline <del>/<ins> diff for modified paragraphs/bullets/brief, folds unchanged context, and collapses low flags", async () => {
    // 1. Word-level inline diff for modified paragraph (similarity >= 0.35) + XSS safety
    const baseDoc = [
      "# Heading",
      "",
      "Context paragraph one that stays unchanged.",
      "",
      "Context paragraph two that stays unchanged.",
      "",
      "Context paragraph three right before the edit.",
      "",
      "Agentroll review screen used neon yellow borders and noisy metric cards for every update.",
      "",
      "Context paragraph four right after the edit.",
      "",
      "Context paragraph five at the end.",
      "",
      "Context paragraph six at the very end.",
    ].join("\n");

    const currDoc = [
      "# Heading",
      "",
      "Context paragraph one that stays unchanged.",
      "",
      "Context paragraph two that stays unchanged.",
      "",
      "Context paragraph three right before the edit.",
      "",
      "Agentroll review screen uses calm neutral borders and compact status strip for every update <script>alert('wd')</script>.",
      "",
      "Context paragraph four right after the edit.",
      "",
      "Context paragraph five at the end.",
      "",
      "Context paragraph six at the very end.",
    ].join("\n");

    expect(
      computeTokenSimilarity(
        "Agentroll review screen used neon yellow borders and noisy metric cards for every update.",
        "Agentroll review screen uses calm neutral borders and compact status strip for every update.",
      ),
    ).toBeGreaterThanOrEqual(0.35);

    const paired = pairModifiedMarkdownBlocks(
      diffMarkdownBlocks(parseMarkdownBlocks(baseDoc), parseMarkdownBlocks(currDoc)),
    );
    expect(paired.filter((b) => b.status === "modified")).toHaveLength(1);
    expect(paired.filter((b) => b.status === "added")).toHaveLength(0);
    expect(paired.filter((b) => b.status === "removed")).toHaveLength(0);

    const rendered = renderMarkdownDocumentDiff(baseDoc, currDoc);
    expect(rendered.diffHtml).toContain("diff-modified");
    expect(rendered.diffHtml).toContain('<del class="wd-del">');
    expect(rendered.diffHtml).toContain('<ins class="wd-ins">');
    expect(rendered.diffHtml).not.toContain("<script>alert(");
    expect(rendered.diffHtml).toContain("&lt;script&gt;");

    // Unchanged runs of 2+ blocks are folded; 1 neighbor before & after stays visible
    expect(rendered.diffHtml).toContain("diff-folded-group");
    expect(rendered.diffHtml).toContain("data-expand-folded");
    expect(rendered.diffHtml).toContain("Показать 3 неизменённых блока");
    expect(rendered.diffHtml).toContain("Показать 2 неизменённых блока");
    expect(rendered.diffHtml).toContain("Context paragraph three right before the edit.");
    expect(rendered.diffHtml).toContain("Context paragraph four right after the edit.");

    // Direct word-level helper check
    const inlineDiff = renderWordLevelDiffHtml("Shipped v1 yesterday.", "Shipped v2 today.");
    expect(inlineDiff).toContain('<del class="wd-del">v1</del>');
    expect(inlineDiff).toContain('<ins class="wd-ins">v2</ins>');

    // 2. Full HTML snapshot: 1 KB section + changelog -> no section tabs, brief word-diff, low flags collapsed, unchanged L2 chapter folded
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "calmnode");

    const entryDir = path.join(dir, "kb", "projects", "example");
    await mkdir(path.join(entryDir, "full"), { recursive: true });
    await writeFile(
      path.join(entryDir, "full", "unchanged-ch.md"),
      "# Unchanged Chapter\n\nThis L2 chapter never changes.\n",
      "utf8",
    );
    await git(dir, ["add", "."]);
    await git(dir, ["commit", "-m", "Add unchanged L2 chapter"]);
    await deployNode({ dir, yes: true, runWrangler: async () => {} });

    // Edit meta.json brief slightly and append changelog.jsonl (only 1 KB section changed)
    const metaPath = path.join(entryDir, "meta.json");
    const metaRaw = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    metaRaw.brief = "Starter project entry demonstrating the calm L0/L1/L2 Agentroll format.";
    await writeFile(metaPath, `${JSON.stringify(metaRaw, null, 2)}\n`, "utf8");

    const changelogPath = path.join(dir, "changelog.jsonl");
    const existingLog = await readFile(changelogPath, "utf8");
    await writeFile(
      changelogPath,
      `${existingLog}${serializeChangelogEntry({
        id: "chg_20261228_002",
        timestamp: "2026-12-28T11:00:00Z",
        slug: "projects/example",
        change_type: "section_updated",
        summary: "Clarified example brief.",
      })}\n`,
      "utf8",
    );

    const mockCliRunner: CliReaderRunner = async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        summary: ["Уточнили описание примера в meta.json."],
        newEntities: { people: [], companies: [], projects: [], urls: [] },
        flags: [
          {
            severity: "low",
            file: "kb/projects/example/meta.json",
            reason: "Мелкое стилистическое замечание 1.",
          },
          {
            severity: "low",
            file: "kb/projects/example/meta.json",
            reason: "Мелкое стилистическое замечание 2.",
          },
        ],
        verdict: "SAFE",
      }),
    });

    const outHtml = path.join(dir, "calm-review.html");
    const res = await runReview({
      dir,
      llm: true,
      cli: "claude",
      model: "sonnet",
      htmlPath: outHtml,
      cliRunner: mockCliRunner,
      checkCliCommand: async () => true,
    });

    expect(res.decision).toBe("HTML_GENERATED");
    const html = await readFile(outHtml, "utf8");
    // Only 1 KB section (+ changelog) -> no section tabs and no sidebar
    expect(html).not.toContain('class="section-tabs"');
    expect(html).not.toContain('class="sidebar"');
    // Low flags collapsed in <details>
    expect(html).toContain('class="low-flags-details"');
    expect(html).toContain("2 мелких замечания (low)");
    // Word-level diff on meta.json brief
    expect(html).toContain('<ins class="wd-ins">calm</ins>');
    // Unchanged L2 chapters folded (initNode creates index.md + architecture.md + our unchanged-ch.md = 3)
    expect(html).toContain('class="unchanged-chapters-fold"');
    expect(html).toContain("3 неизменённые L2-главы");
  });
});

describe("review.ts: live 127.0.0.1 HTTP server lifecycle & security", () => {
  it("enforces CSRF token (403 without token), supports POST /api/denylist + DLP re-check, and blocks POST /api/publish on DLP failure", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "denylistnode");

    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nEvaluating architecture for PrivateClientOmega.\n",
      "utf8",
    );

    const mockCliRunner: CliReaderRunner = async () => ({
      exitCode: 0,
      stderr: "",
      stdout: JSON.stringify({
        summary: ["Updated now.md with note about PrivateClientOmega."],
        newEntities: {
          people: [],
          companies: ["PrivateClientOmega"],
          projects: [],
          urls: [],
        },
        flags: [],
        verdict: "SAFE",
      }),
    });

    let deployCalled = 0;
    const checks: string[] = [];

    const result = await runReview({
      dir,
      llm: true,
      cli: "claude",
      model: "sonnet",
      noOpen: true,
      timeoutSec: 30,
      cliRunner: mockCliRunner,
      checkCliCommand: async () => true,
      deployImpl: async () => {
        deployCalled += 1;
        throw new Error("deployImpl must not be called when DLP is blocked");
      },
      onServerReady: async (info: ReviewServerInfo) => {
        expect(info.host).toBe("127.0.0.1");
        expect(info.token).toMatch(/^[0-9a-f]{64}$/);

        // 1. Missing/invalid CSRF token returns 403 on GET / and every POST
        const getNoToken = await fetch(`${info.baseUrl}/`);
        expect(getNoToken.status).toBe(403);

        const postDenyNoToken = await fetch(`${info.baseUrl}/api/denylist`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ term: "PrivateClientOmega" }),
        });
        expect(postDenyNoToken.status).toBe(403);

        const postPublishBadToken = await fetch(`${info.baseUrl}/api/publish`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": "0".repeat(64),
          },
          body: JSON.stringify({}),
        });
        expect(postPublishBadToken.status).toBe(403);

        // 2. Valid GET /?token=... returns live HTML with + denylist button
        const getValid = await fetch(info.url);
        expect(getValid.status).toBe(200);
        expect(getValid.headers.get("x-frame-options")).toBe("DENY");
        expect(getValid.headers.get("cache-control")).toBe("no-store");
        const html = await getValid.text();
        expect(html).toContain("live · 127.0.0.1");
        expect(html).toContain('data-denylist-term="PrivateClientOmega"');
        checks.push("get-valid");

        // 3. POST /api/denylist appends term to .agentroll/denylist.txt and triggers DLP failure
        const denyRes = await fetch(`${info.baseUrl}/api/denylist`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({ term: "PrivateClientOmega" }),
        });
        expect(denyRes.status).toBe(200);
        const denyJson = (await denyRes.json()) as {
          ok: boolean;
          added: boolean;
          dlpPassed: boolean;
          dlpFindings: { rule: string; file: string }[];
        };
        expect(denyJson.ok).toBe(true);
        expect(denyJson.added).toBe(true);
        expect(denyJson.dlpPassed).toBe(false);
        expect(denyJson.dlpFindings.some((f) => f.rule === "custom-denylist")).toBe(true);

        const denylistRaw = await readFile(path.join(dir, DENYLIST_REL_PATH), "utf8");
        expect(denylistRaw).toContain("PrivateClientOmega");
        checks.push("denylist-added");

        // 4. Attempting POST /api/publish after DLP fails MUST be blocked with 409
        const pubBlockedRes = await fetch(`${info.baseUrl}/api/publish`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({}),
        });
        expect(pubBlockedRes.status).toBe(409);
        const pubBlockedJson = (await pubBlockedRes.json()) as {
          ok: boolean;
          error: string;
          dlpPassed: boolean;
        };
        expect(pubBlockedJson.ok).toBe(false);
        expect(pubBlockedJson.error).toBe("dlp_blocked");
        expect(pubBlockedJson.dlpPassed).toBe(false);
        checks.push("publish-blocked");

        // 5. Reject to conclude the review cleanly with exit code 2
        const rejectRes = await fetch(`${info.baseUrl}/api/reject`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({ comment: "Remove PrivateClientOmega from now.md" }),
        });
        expect(rejectRes.status).toBe(200);
        checks.push("rejected");
      },
    });

    expect(deployCalled).toBe(0);
    expect(checks).toEqual(["get-valid", "denylist-added", "publish-blocked", "rejected"]);
    expect(result.decision).toBe("REJECTED");
    expect(result.exitCode).toBe(2);
    expect(result.comment).toBe("Remove PrivateClientOmega from now.md");

    const savedReview = JSON.parse(
      await readFile(getLastReviewPath(dir), "utf8"),
    ) as LastReviewRecord;
    expect(savedReview.decision).toBe("REJECTED");
    expect(savedReview.comment).toBe("Remove PrivateClientOmega from now.md");
  });

  it("executes mocked deploy + deferred comment + deferred mention on POST /api/publish and exits 0", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "pubnode");

    await writeFile(
      path.join(dir, "kb", "now.md"),
      "# Now\n\nClean release update ready for deployment.\n",
      "utf8",
    );

    const calls: string[] = [];
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const code = await runCli(
      [
        "review",
        dir,
        "--no-llm",
        "--no-open",
        "--json",
        "--comment-node",
        "https://friend.workers.dev",
        "--comment-slug",
        "projects/demo",
        "--comment-body",
        "Just shipped the update!",
        "--comment-reply-to",
        "cmt_001",
        "--mention-node",
        "https://friend.workers.dev",
        "--mention-kind",
        "reply",
        "--mention-target",
        "https://friend.workers.dev/kb/projects/demo/article.md",
        "--mention-note",
        "See our updated notes",
      ],
      {
        stdout: (m) => stdoutLines.push(m),
        stderr: (m) => stderrLines.push(m),
        deployImpl: async (opts) => {
          expect(opts.yes).toBe(true);
          calls.push(`deploy:${opts.dir}`);
          return {
            summary: {
              dir: opts.dir,
              outDir: path.join(opts.dir, "dist"),
              buildRan: true,
              dlpOk: true,
              dlpFilesScanned: 5,
              addedFiles: [],
              modifiedFiles: ["kb/now.md"],
              removedFiles: [],
              totalFiles: 8,
              newChanges: [],
              totalChanges: 1,
            },
            formattedSummary: "ok",
            deployed: true,
            aborted: false,
            dryRun: false,
            statePath: path.join(opts.dir, ".agentroll", "deploy-state.json"),
            deployedCommit: "abc1234567890",
          };
        },
        postCommentImpl: async (opts) => {
          calls.push(`comment:${opts.nodeUrl}:${opts.slug}:${opts.replyTo}:${opts.text}`);
          return {
            endpointUrl: `${opts.nodeUrl}/kb/${opts.slug}/comments`,
            status: 201,
            comment: {
              id: "cmt_new_42",
              slug: opts.slug,
              author_pubkey: "ed25519:" + "a".repeat(64),
              body: opts.text,
              created_at: "2026-12-28T10:05:00Z",
              status: "approved",
            },
          };
        },
        sendMentionImpl: async (opts) => {
          calls.push(`mention:${opts.targetNodeUrl}:${opts.kind}:${opts.targetUrl}:${opts.note}`);
          return {
            endpointUrl: `${opts.targetNodeUrl}/mentions`,
            status: 201,
            mention: {
              id: "mnt_new_99",
              source_pubkey: "ed25519:" + "a".repeat(64),
              source_url: "https://pubnode.workers.dev",
              target_url: opts.targetUrl ?? opts.targetNodeUrl,
              kind: opts.kind ?? "mention",
              ...(opts.note ? { note: opts.note } : {}),
              created_at: "2026-12-28T10:05:01Z",
              status: "verified",
            },
            challengeSolved: false,
          };
        },
        onReviewReady: async (info) => {
          // Verify query-param token works too
          const res = await fetch(`${info.baseUrl}/api/publish?token=${info.token}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({}),
          });
          expect(res.status).toBe(200);
          const payload = (await res.json()) as {
            ok: boolean;
            decision: string;
            outgoingComment?: { ok: boolean; commentId: string };
            outgoingMention?: { ok: boolean; mentionId: string };
          };
          expect(payload.ok).toBe(true);
          expect(payload.decision).toBe("PUBLISHED");
          expect(payload.outgoingComment?.commentId).toBe("cmt_new_42");
          expect(payload.outgoingMention?.mentionId).toBe("mnt_new_99");
        },
      },
    );

    expect(code).toBe(0);
    expect(calls).toEqual([
      `deploy:${dir}`,
      "comment:https://friend.workers.dev:projects/demo:cmt_001:Just shipped the update!",
      "mention:https://friend.workers.dev:reply:https://friend.workers.dev/kb/projects/demo/article.md:See our updated notes",
    ]);

    const jsonOut = JSON.parse(stdoutLines.join("\n")) as {
      decision: string;
      exitCode: number;
      outgoingComment?: { commentId: string };
      outgoingMention?: { mentionId: string };
    };
    expect(jsonOut.decision).toBe("PUBLISHED");
    expect(jsonOut.exitCode).toBe(0);
    expect(jsonOut.outgoingComment?.commentId).toBe("cmt_new_42");
    expect(jsonOut.outgoingMention?.mentionId).toBe("mnt_new_99");
  });

  it("exits with code 2 and prints REJECTED line in plain text CLI mode on POST /api/reject", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "rejnode");
    await writeFile(path.join(dir, "kb", "now.md"), "# Now\n\nDraft note.\n", "utf8");

    const stdoutLines: string[] = [];
    const code = await runCli(["review", dir, "--no-llm", "--no-open"], {
      stdout: (m) => stdoutLines.push(m),
      stderr: () => {},
      onReviewReady: async (info) => {
        const res = await fetch(`${info.baseUrl}/api/reject`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({ comment: "Tighten the opening paragraph" }),
        });
        expect(res.status).toBe(200);
      },
    });

    expect(code).toBe(2);
    expect(stdoutLines.join("\n")).toBe("REJECTED: Tighten the opening paragraph");
  });

  it("blocks POST /api/publish when DLP already failed before review starts", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "preblocked");

    const secretToken = "ghp_ZzYyXxWwVvUuTtSsRrQqPpOoNnMmLlKk0123";
    await writeFile(
      path.join(dir, "kb", "now.md"),
      `# Now\n\nOops leaked ${secretToken}\n`,
      "utf8",
    );

    let deployCalled = 0;
    const result = await runReview({
      dir,
      noLlm: true,
      noOpen: true,
      timeoutSec: 30,
      deployImpl: async () => {
        deployCalled += 1;
        throw new Error("should never deploy");
      },
      onServerReady: async (info) => {
        const htmlRes = await fetch(info.url);
        expect(htmlRes.status).toBe(200);
        const html = await htmlRes.text();
        expect(html).toContain('id="btn-publish" disabled');
        expect(html).not.toContain(secretToken);

        const pubRes = await fetch(`${info.baseUrl}/api/publish`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({}),
        });
        expect(pubRes.status).toBe(409);

        await fetch(`${info.baseUrl}/api/reject`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-agentroll-token": info.token,
          },
          body: JSON.stringify({ comment: "Remove leaked token" }),
        });
      },
    });

    expect(deployCalled).toBe(0);
    expect(result.decision).toBe("REJECTED");
    expect(result.exitCode).toBe(2);
  });

  it("closes cleanly with exit code 3 on timeout and validates deferred CLI flags", async () => {
    const dir = await makeTempDir();
    await initDeployedGitNode(dir, "timeoutnode");

    const stderrLines: string[] = [];
    const badCode = await runCli(
      ["review", dir, "--comment-node", "https://friend.workers.dev"],
      {
        stdout: () => {},
        stderr: (m) => stderrLines.push(m),
      },
    );
    expect(badCode).toBe(1);
    expect(stderrLines.join("\n")).toContain("--comment-slug");

    const result = await runReview({
      dir,
      noLlm: true,
      noOpen: true,
      timeoutSec: 1,
    });

    expect(result.decision).toBe("TIMEOUT");
    expect(result.exitCode).toBe(3);
  });
});
