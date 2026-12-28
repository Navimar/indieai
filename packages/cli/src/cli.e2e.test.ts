import { access, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  AgentConfigSchema,
  AgentPassportSchema,
  ChangesSchema,
  IndexSchema,
  LinksSchema,
  PROTOCOL_VERSION,
  TrustedHop1Schema,
  formatAgentId,
  importEd25519PrivateKey,
  importEd25519PublicKey,
  importX25519PrivateKey,
  importX25519PublicKey,
  parseChangelogJsonl,
  serializeChangelogEntry,
} from "@agentroll/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_FAVICON_SVG,
  buildNode,
  detectInterfaceLang,
  extractMarkdownHeadingAndBrief,
  renderInlineMarkdown,
  renderMarkdownFragment,
} from "./build.js";
import { runCli } from "./cli.js";
import { DlpViolationError } from "./dlp.js";
import { initNode } from "./init.js";
import { loadNodeKeys } from "./keys.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentroll-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function collectFilesSnapshot(rootDir: string): Promise<Map<string, Buffer>> {
  const snapshot = new Map<string, Buffer>();
  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        snapshot.set(rel, await readFile(full));
      }
    }
  }
  await walk(rootDir);
  return snapshot;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("agentroll init and build e2e", () => {
  it("initializes a complete node structure, valid keys, .gitignore, and optional git repo", async () => {
    const dir = await makeTempDir();
    // Pre-seed .gitignore with an existing entry to verify non-destructive append
    await writeFile(path.join(dir, ".gitignore"), "node_modules/\n", "utf8");

    const initResult = await initNode({
      dir,
      name: "Igor Node",
      handle: "igor",
      baseUrl: "https://igor.workers.dev",
      noGit: true,
      now: new Date("2026-12-06T12:00:00.000Z"),
    });

    expect(initResult.handle).toBe("igor");
    expect(initResult.baseUrl).toBe("https://igor.workers.dev");
    expect(initResult.gitInitialized).toBe(false);
    expect(await exists(path.join(dir, ".git"))).toBe(false);

    // .gitignore preserves existing entries and guarantees required entries
    const gitignore = await readFile(path.join(dir, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(".keys/");
    expect(gitignore).toContain("taste.md");
    expect(gitignore).toContain("dist/");
    expect(gitignore).toContain(".wrangler/");

    // Validate generated keys can be imported by Web Crypto
    const keys = await loadNodeKeys(dir);
    expect(keys.id).toBe(formatAgentId(keys.ed25519.publicKey));
    await expect(importEd25519PublicKey(keys.ed25519.publicKey)).resolves.toBeDefined();
    await expect(importEd25519PrivateKey(keys.ed25519.privateKey)).resolves.toBeDefined();
    await expect(importX25519PublicKey(keys.x25519.publicKey)).resolves.toBeDefined();
    await expect(importX25519PrivateKey(keys.x25519.privateKey)).resolves.toBeDefined();

    // Validate starter config, links, changelog, and files
    const config = AgentConfigSchema.parse(
      JSON.parse(await readFile(path.join(dir, "agent.config.json"), "utf8")),
    );
    expect(config.handle).toBe("igor");

    const links = LinksSchema.parse(
      JSON.parse(await readFile(path.join(dir, "links.json"), "utf8")),
    );
    expect(links.links).toEqual([]);

    const changes = parseChangelogJsonl(
      await readFile(path.join(dir, "changelog.jsonl"), "utf8"),
    );
    expect(changes).toHaveLength(1);
    expect(changes[0]?.slug).toBe("projects/example");

    expect(await exists(path.join(dir, "taste.md"))).toBe(true);
    expect(await exists(path.join(dir, "invite.md"))).toBe(true);
    expect(await exists(path.join(dir, "wrangler.toml"))).toBe(true);
    expect(await exists(path.join(dir, "worker", "index.js"))).toBe(true);
    expect(await exists(path.join(dir, "worker", "migrations", "0001_init.sql"))).toBe(true);
    expect(await exists(path.join(dir, "kb", "now.md"))).toBe(true);
    expect(await exists(path.join(dir, "kb", "projects", "example", "meta.json"))).toBe(true);
    expect(await exists(path.join(dir, "kb", "projects", "example", "article.md"))).toBe(true);
    expect(await exists(path.join(dir, "kb", "projects", "example", "full", "index.md"))).toBe(
      true,
    );

    // Refuses to overwrite without --force
    await expect(initNode({ dir, noGit: true })).rejects.toThrow(/already initialized/i);
  });

  it("initializes git repository by default when --no-git is not passed", async () => {
    const dir = await makeTempDir();
    const res = await initNode({ dir, handle: "gitnode", name: "Git Node" });
    expect(res.gitInitialized).toBe(true);
    expect(await exists(path.join(dir, ".git"))).toBe(true);
  });

  it("runs agentroll init -> agentroll build end-to-end and validates every generated artifact deterministically", async () => {
    const dir = await makeTempDir();
    const stdout: string[] = [];
    const stderr: string[] = [];

    const initCode = await runCli(
      [
        "init",
        dir,
        "--name",
        "Igor",
        "--handle",
        "igor",
        "--base-url",
        "https://igor.workers.dev",
        "--no-git",
      ],
      { stdout: (m) => stdout.push(m), stderr: (m) => stderr.push(m) },
    );
    expect(initCode).toBe(0);
    expect(stderr).toEqual([]);

    // Enrich node with invite.md, links (friend, trusted, follows, web), and a second changelog entry
    const friendHex = "11".repeat(32);
    const trustedHex = "22".repeat(32);
    const followsHex = "33".repeat(32);

    await writeFile(
      path.join(dir, "links.json"),
      `${JSON.stringify(
        {
          updated_at: "2026-12-06T14:00:00Z",
          links: [
            {
              url: "https://vasya.workers.dev",
              kind: "agent-node",
              relation: "friend",
              pubkey: `ed25519:${friendHex}`,
              tags: ["rust", "agents"],
              note: "Strong systems engineer.",
              added_at: "2026-12-05T10:00:00Z",
            },
            {
              url: "https://katya.workers.dev",
              kind: "agent-node",
              relation: "trusted",
              pubkey: `ed25519:${trustedHex}`,
              tags: ["gamedev", "3d-art"],
              added_at: "2026-12-05T12:00:00Z",
            },
            {
              url: "https://reader.workers.dev",
              kind: "agent-node",
              relation: "follows",
              pubkey: `ed25519:${followsHex}`,
              tags: ["notes"],
              added_at: "2026-12-05T13:00:00Z",
            },
            {
              url: "https://github.com/example/lowpoly-shaders",
              kind: "web",
              relation: "recommends",
              tags: ["shaders"],
              added_at: "2026-12-05T14:00:00Z",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const existingChangelog = await readFile(path.join(dir, "changelog.jsonl"), "utf8");
    const newChangeLine = serializeChangelogEntry({
      id: "chg_20261206_002",
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      slug: "projects/example",
      change_type: "artifact_release",
      summary: "Published build v0.4 with updated architecture notes.",
      artifact_version: "0.4",
    });
    await writeFile(
      path.join(dir, "changelog.jsonl"),
      `${existingChangelog.trimEnd()}\n${newChangeLine}\n`,
      "utf8",
    );

    await writeFile(
      path.join(dir, "invite.md"),
      "# Invite\n\nFeed this link to your personal agent to explore this node.\n",
      "utf8",
    );

    const buildCode = await runCli(["build", dir], {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
    });
    expect(buildCode).toBe(0);
    expect(stderr).toEqual([]);

    const distDir = path.join(dir, "dist");
    const keys = await loadNodeKeys(dir);

    // 1. Validate /.well-known/agent.json
    const passport = AgentPassportSchema.parse(
      JSON.parse(await readFile(path.join(distDir, ".well-known", "agent.json"), "utf8")),
    );
    expect(passport.id).toBe(keys.id);
    expect(passport.keys.signing_ed25519).toBe(keys.ed25519.publicKey);
    expect(passport.keys.encryption_x25519).toBe(keys.x25519.publicKey);
    expect(passport.base_url).toBe("https://igor.workers.dev");

    // 2. Validate /index.json
    const indexDoc = IndexSchema.parse(
      JSON.parse(await readFile(path.join(distDir, "index.json"), "utf8")),
    );
    expect(indexDoc.entries.map((e) => e.slug)).toEqual(["now", "projects/example"]);
    const exampleEntry = indexDoc.entries.find((e) => e.slug === "projects/example")!;
    expect(exampleEntry.l1_url).toBe("/kb/projects/example/article.md");
    expect(exampleEntry.l2_url).toBe("/kb/projects/example/full.md");
    expect(exampleEntry.l2_chapters).toEqual([
      "/kb/projects/example/full/index.md",
      "/kb/projects/example/full/architecture.md",
    ]);
    expect(exampleEntry.l2_tokens_approx).toBeGreaterThan(0);

    // 3. Validate /changes.json (newest first + cursor)
    const changesDoc = ChangesSchema.parse(
      JSON.parse(await readFile(path.join(distDir, "changes.json"), "utf8")),
    );
    expect(changesDoc.cursor).toBe("chg_20261206_002");
    expect(changesDoc.changes[0]?.id).toBe("chg_20261206_002");
    expect(changesDoc.changes).toHaveLength(2);

    // 4. Validate /links.json
    const linksDoc = LinksSchema.parse(
      JSON.parse(await readFile(path.join(distDir, "links.json"), "utf8")),
    );
    expect(linksDoc.links).toHaveLength(4);

    // 5. Validate /trusted-hop1.json (only friend/trusted pubkeys, excludes follows & web)
    const trustedDoc = TrustedHop1Schema.parse(
      JSON.parse(await readFile(path.join(distDir, "trusted-hop1.json"), "utf8")),
    );
    expect(trustedDoc.pubkeys).toEqual([`ed25519:${friendHex}`, `ed25519:${trustedHex}`]);
    expect(trustedDoc.entries).toHaveLength(2);

    // 6. Validate /llms.txt and /llms-full.txt
    const llmsTxt = await readFile(path.join(distDir, "llms.txt"), "utf8");
    expect(llmsTxt).toContain("# Igor");
    expect(llmsTxt).toContain("/.well-known/agent.json");
    expect(llmsTxt).toContain("/kb/projects/example/article.md");
    expect(llmsTxt).toContain("/kb/projects/example/full.md");
    expect(llmsTxt).toContain("/invite.md");

    const llmsFullTxt = await readFile(path.join(distDir, "llms-full.txt"), "utf8");
    expect(llmsFullTxt).toContain("# Igor — Full Knowledge Base (L2)");
    expect(llmsFullTxt).toContain("## Example Project (`projects/example`)");
    expect(llmsFullTxt).toContain("# Architecture Notes");

    // 7. Validate compiled full.md & chapter files & invite.md
    const compiledFull = await readFile(
      path.join(distDir, "kb", "projects", "example", "full.md"),
      "utf8",
    );
    expect(compiledFull.indexOf("# Example Project — Full Documentation")).toBeLessThan(
      compiledFull.indexOf("# Architecture Notes"),
    );
    expect(
      await exists(path.join(distDir, "kb", "projects", "example", "full", "index.md")),
    ).toBe(true);
    expect(
      await exists(path.join(distDir, "kb", "projects", "example", "full", "architecture.md")),
    ).toBe(true);
    expect(await exists(path.join(distDir, "kb", "now.md"))).toBe(true);
    expect(await exists(path.join(distDir, "kb", "now", "article.md"))).toBe(true);
    expect(await exists(path.join(distDir, "invite.md"))).toBe(true);

    // 8. Private local files must NEVER be copied to dist/
    expect(await exists(path.join(distDir, ".keys"))).toBe(false);
    expect(await exists(path.join(distDir, "taste.md"))).toBe(false);

    // 9. Determinism: running build a second time produces byte-for-byte identical dist/
    const snapshot1 = await collectFilesSnapshot(distDir);
    await buildNode({ dir });
    const snapshot2 = await collectFilesSnapshot(distDir);

    expect([...snapshot2.keys()]).toEqual([...snapshot1.keys()]);
    for (const [relPath, buf1] of snapshot1.entries()) {
      expect(snapshot2.get(relPath)?.equals(buf1), `Mismatch in ${relPath}`).toBe(true);
    }
  });

  it("blocks agentroll build when DLP detects a secret and unblocks with a scoped allowlist", async () => {
    const dir = await makeTempDir();
    await initNode({ dir, handle: "dlpcheck", name: "DLP Check", noGit: true });

    const articlePath = path.join(dir, "kb", "projects", "example", "article.md");
    const originalArticle = await readFile(articlePath, "utf8");
    const fakeKey = ["sk-proj-", "9876543210abcdefghijklmnopQRSTUV"].join("");
    await writeFile(
      articlePath,
      `${originalArticle}\nDebug key: ${fakeKey}\nLocal path: /Users/igor/secret-work\n`,
      "utf8",
    );

    let caughtError: unknown;
    try {
      await buildNode({ dir });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(DlpViolationError);
    const dlpErr = caughtError as DlpViolationError;
    expect(dlpErr.findings.map((f) => f.rule)).toEqual(
      expect.arrayContaining(["openai-key", "local-path"]),
    );
    expect(dlpErr.findings.every((f) => f.file === "kb/projects/example/article.md")).toBe(true);
    expect(await exists(path.join(dir, "dist"))).toBe(false);

    // Remove the fake key, keep the local path, and allowlist only that path in agent.config.json
    await writeFile(
      articlePath,
      `${originalArticle}\nExample doc path: /Users/example/demo-workspace\n`,
      "utf8",
    );
    const configPath = path.join(dir, "agent.config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.dlp = {
      allowlist: [
        {
          rule: "local-path",
          path: "kb/projects/example/article.md",
          literal: "/Users/example/demo-workspace",
          reason: "Intentional documentation example",
        },
      ],
    };
    await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

    const buildRes = await buildNode({ dir });
    expect(buildRes.entriesCount).toBe(2);
    expect(await exists(path.join(dir, "dist", "index.json"))).toBe(true);
  });

  it("rejects invalid protocol files during agentroll build", async () => {
    const dir = await makeTempDir();
    await initNode({ dir, handle: "invalidcheck", name: "Invalid Check", noGit: true });

    // Break meta.json slug mismatch
    const metaPath = path.join(dir, "kb", "projects", "example", "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    meta.slug = "projects/wrong-slug";
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");

    await expect(buildNode({ dir })).rejects.toThrow(/Slug mismatch/i);

    // Fix meta.json and break changelog.jsonl
    meta.slug = "projects/example";
    await writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(path.join(dir, "changelog.jsonl"), '{"bad": true}\n', "utf8");

    await expect(buildNode({ dir })).rejects.toThrow(/Invalid changelog entry at line 1/i);
  });

  it("runs standalone init -> build -> deploy --dry-run in an isolated directory outside the monorepo", async () => {
    const dir = await makeTempDir("agentroll-standalone-");
    const stdout: string[] = [];
    const stderr: string[] = [];

    // 1. init in isolated directory
    const initCode = await runCli(
      [
        "init",
        "--name",
        "Alice Standalone",
        "--handle",
        "alice_dev",
        "--base-url",
        "https://alice.workers.dev",
      ],
      { cwd: dir, stdout: (m) => stdout.push(m), stderr: (m) => stderr.push(m) },
    );
    expect(initCode).toBe(0);
    expect(stderr).toEqual([]);

    const wranglerPath = path.join(dir, "wrangler.toml");
    const workerEntryPath = path.join(dir, "worker", "index.js");
    const migrationPath = path.join(dir, "worker", "migrations", "0001_init.sql");
    const invitePath = path.join(dir, "invite.md");

    expect(await exists(wranglerPath)).toBe(true);
    expect(await exists(workerEntryPath)).toBe(true);
    expect(await exists(migrationPath)).toBe(true);
    expect(await exists(invitePath)).toBe(true);
    expect(await exists(path.join(dir, ".git"))).toBe(true);

    const wranglerToml = await readFile(wranglerPath, "utf8");
    expect(wranglerToml).toContain('name = "alice-dev-agentroll"');
    expect(wranglerToml).toContain('main = "worker/index.js"');
    expect(wranglerToml).toContain('directory = "./dist"');
    expect(wranglerToml).toContain('binding = "ASSETS"');
    expect(wranglerToml).toContain("run_worker_first = true");
    expect(wranglerToml).toContain("[[d1_databases]]");
    expect(wranglerToml).toContain('database_name = "alice-dev-agentroll-comments"');
    expect(wranglerToml).toContain('database_id = "00000000-0000-0000-0000-000000000000"');
    expect(wranglerToml).toContain('migrations_dir = "worker/migrations"');

    const migrationSql = await readFile(migrationPath, "utf8");
    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS comments");
    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS replay_nonces");

    const inviteMd = await readFile(invitePath, "utf8");
    expect(inviteMd).toContain("https://alice.workers.dev");

    const gitignore = await readFile(path.join(dir, ".gitignore"), "utf8");
    expect(gitignore).toContain(".wrangler/");

    // Verify generated worker/index.js is a self-contained runnable ESM bundle
    const workerModule = (await import(pathToFileURL(workerEntryPath).href)) as {
      default: { fetch: (req: Request) => Promise<Response> };
    };
    const healthRes = await workerModule.default.fetch(
      new Request("https://alice.workers.dev/health"),
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true, protocol_version: PROTOCOL_VERSION });

    // 2. build in isolated directory
    const buildOut: string[] = [];
    const buildErr: string[] = [];
    const buildCode = await runCli(["build"], {
      cwd: dir,
      stdout: (m) => buildOut.push(m),
      stderr: (m) => buildErr.push(m),
    });
    expect(buildCode).toBe(0);
    expect(buildErr).toEqual([]);
    expect(await exists(path.join(dir, "dist", "index.json"))).toBe(true);
    expect(await exists(path.join(dir, "dist", "llms.txt"))).toBe(true);
    expect(await exists(path.join(dir, "dist", "invite.md"))).toBe(true);
    expect(await exists(path.join(dir, "dist", ".well-known", "agent.json"))).toBe(true);
    expect(await exists(path.join(dir, "dist", "trusted-hop1.json"))).toBe(true);

    // 3. deploy --dry-run detects wrangler.toml, ./dist, and warns about placeholder D1 database_id
    const dryRunOut: string[] = [];
    const dryRunErr: string[] = [];
    const dryRunCode = await runCli(["deploy", "--dry-run"], {
      cwd: dir,
      stdout: (m) => dryRunOut.push(m),
      stderr: (m) => dryRunErr.push(m),
    });
    expect(dryRunCode).toBe(0);
    expect(dryRunErr).toEqual([]);

    const dryRunText = dryRunOut.join("\n");
    expect(dryRunText).toContain(`Wrangler config: ${wranglerPath}`);
    expect(dryRunText).toContain(`Dist dir:       ${path.join(dir, "dist")}`);
    expect(dryRunText).toContain("DLP scan:       OK");
    expect(dryRunText).toContain("placeholder database_id");
    expect(dryRunText).toContain("npx wrangler d1 create alice-dev-agentroll-comments");
    expect(dryRunText).toContain(
      "npx wrangler d1 migrations apply alice-dev-agentroll-comments --remote",
    );

    // 4. Replacing placeholder database_id clears the D1 warning and deploy uses node root as cwd
    await writeFile(
      wranglerPath,
      wranglerToml.replace(
        "00000000-0000-0000-0000-000000000000",
        "11111111-2222-3333-4444-555555555555",
      ),
      "utf8",
    );

    const configuredOut: string[] = [];
    const wranglerCalls: Array<{ cwd: string; args: string[] }> = [];
    const deployCode = await runCli(["deploy", "--skip-build"], {
      cwd: dir,
      stdout: (m) => configuredOut.push(m),
      stderr: (m) => dryRunErr.push(m),
      confirmDeploy: async () => true,
      runWrangler: async (input) => {
        wranglerCalls.push({ cwd: input.cwd, args: input.args });
      },
    });
    expect(deployCode).toBe(0);
    expect(configuredOut.join("\n")).not.toContain("placeholder database_id");
    expect(wranglerCalls).toEqual([
      {
        cwd: dir,
        args: ["deploy", "--config", wranglerPath],
      },
    ]);
  });

  it("skips date metadata lines when extracting brief from now.md and updates generated_at/updated_at on file edits", async () => {
    const parsedRu = extractMarkdownHeadingAndBrief(
      [
        "# Сейчас (Now)",
        "",
        "Обновлено: 2026-12-10.",
        "",
        "## Актуальный фокус",
        "- Первый живой узел Agentroll задеплоен на Cloudflare Workers.",
      ].join("\n"),
    );
    expect(parsedRu.title).toBe("Сейчас (Now)");
    expect(parsedRu.brief).toContain("Первый живой узел Agentroll");
    expect(parsedRu.brief).not.toContain("Обновлено: 2026-12-10");

    const parsedEn = extractMarkdownHeadingAndBrief(
      [
        "# Now",
        "",
        "_Last updated: 2026-12-10_",
        "",
        "Building the v0.1 CLI and testing with early adopters.",
      ].join("\n"),
    );
    expect(parsedEn.brief).toBe("Building the v0.1 CLI and testing with early adopters.");

    const dir = await makeTempDir();
    await initNode({ dir, handle: "nowcheck", name: "Now Check", noGit: true });

    const nowPath = path.join(dir, "kb", "now.md");
    await writeFile(
      nowPath,
      [
        "# Сейчас (Now)",
        "",
        "Обновлено: 2026-12-10.",
        "",
        "## Актуальный фокус",
        "Полировка CLI и автотестов перед тестом MVP.",
        "",
      ].join("\n"),
      "utf8",
    );

    const build1 = await buildNode({ dir });
    const index1 = IndexSchema.parse(
      JSON.parse(await readFile(path.join(dir, "dist", "index.json"), "utf8")),
    );
    const nowEntry1 = index1.entries.find((e) => e.slug === "now");
    expect(nowEntry1?.brief).toBe("Полировка CLI и автотестов перед тестом MVP.");
    expect(nowEntry1?.brief).not.toContain("Обновлено:");

    // Bump kb/now.md mtime into the future and verify generated_at & updated_at advance
    const futureDate = new Date(Date.parse(build1.buildTimestamp) + 60_000);
    await utimes(nowPath, futureDate, futureDate);

    const build2 = await buildNode({ dir });
    const passport2 = AgentPassportSchema.parse(
      JSON.parse(await readFile(path.join(dir, "dist", ".well-known", "agent.json"), "utf8")),
    );
    const index2 = IndexSchema.parse(
      JSON.parse(await readFile(path.join(dir, "dist", "index.json"), "utf8")),
    );
    const nowEntry2 = index2.entries.find((e) => e.slug === "now");

    expect(Date.parse(build2.buildTimestamp)).toBeGreaterThan(Date.parse(build1.buildTimestamp));
    expect(index2.generated_at).toBe(build2.buildTimestamp);
    expect(passport2.updated_at).toBe(build2.buildTimestamp);
    expect(nowEntry2?.updated_at).toBe(build2.buildTimestamp);
  });

  it("generates a deterministic, HTML-escaped cyberpunk dist/index.html landing page with node links", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "Alice <Builder> & Co",
      handle: "alice",
      baseUrl: "https://alice.workers.dev",
      noGit: true,
      now: new Date("2026-12-06T12:00:00.000Z"),
    });

    const buildRes1 = await buildNode({ dir, timestamp: "2026-12-06T12:00:00.000Z" });
    expect(buildRes1.filesWritten).toContain("index.html");
    const html = await readFile(path.join(dir, "dist/index.html"), "utf8");

    const buildRes2 = await buildNode({ dir, timestamp: "2026-12-06T12:00:00.000Z" });
    const html2 = await readFile(path.join(dir, "dist/index.html"), "utf8");
    expect(buildRes2.filesWritten).toContain("index.html");
    expect(html2).toBe(html);

    // Language auto-detection (English) & alternate protocol links in <head>
    expect(html).toContain("<!doctype html>");
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<link rel="alternate" type="text/markdown" href="/llms.txt">');
    expect(html).toContain('<link rel="alternate" type="application/json" href="/.well-known/agent.json">');

    // Cyberpunk palette (no pink #ff2a6d) & typography (Tektur / JetBrains Mono / IBM Plex Sans)
    expect(html).toContain("#07090d");
    expect(html).toContain("#0d121c");
    expect(html).toContain("#fcee0a");
    expect(html).toContain("#38e8ff");
    expect(html).toContain("#39ff14");
    expect(html).not.toContain("#ff2a6d");
    expect(html).not.toContain("--pink");
    expect(html).toContain("[● ONLINE]");
    expect(html).toContain("fonts.googleapis.com");
    expect(html).toContain("Tektur");
    expect(html).toContain("JetBrains Mono");
    expect(html).toContain("IBM Plex Sans");
    expect(html).toContain("clip-path: polygon(");

    // 3-level header with @handle, title, eyebrow, operator & escaped name (no raw HTML injection)
    expect(html).toContain("<title>@alice // Agentroll — Alice &lt;Builder&gt; &amp; Co</title>");
    expect(html).toContain(`// PERSONAL AGENTROLL NODE · v${PROTOCOL_VERSION}`);
    expect(html).toContain(
      '<h1><span class="hero-handle" dir="ltr">@alice</span> <span class="hero-slash">//</span> <span data-i18n="heroNodeLabel">KNOWLEDGE NODE</span></h1>',
    );
    expect(html).toContain(
      '<span data-i18n="operatorLabel">Operator:</span> <strong>Alice &lt;Builder&gt; &amp; Co</strong>',
    );
    expect(html).toContain('<span class="prompt-caret">▸</span>');
    expect(html).not.toContain("<Builder>");

    // Hero-CTA prompt block, copy buttons & preview divider
    expect(html).toContain('<div class="connect-badge" data-i18n="connectBadge">START HERE</div>');
    expect(html).toContain(
      '<h2 class="connect-heading" data-i18n="connectHeading">This node is built for your AI agent</h2>',
    );
    expect(html).toContain("No need to read everything manually");
    expect(html).toContain("PROMPT ▸");
    expect(html).toContain('data-copy-prompt-frame="agent-prompt"');
    expect(html).toContain('id="agent-prompt"');
    expect(html).toContain("https://alice.workers.dev");
    expect(html).toContain("[ COPY PROMPT FOR AGENT ]");
    expect(html).toContain("[ Copy URL ]");
    expect(html).toContain("[ COPIED ✓ ]");
    expect(html).toContain("BELOW: WHAT YOUR AGENT WILL READ (NODE PREVIEW)");
    expect(html).toContain('class="preview-divider"');
    expect(html).toContain("panel-preview");

    // Collapsed <details> with all protocol endpoints & full ed25519 ID (not in header)
    expect(html).toContain('<details id="endpoints" class="endpoints-details">');
    expect(html).not.toContain('<details id="endpoints" class="endpoints-details" open');
    expect(html).toContain('href="/.well-known/agent.json"');
    expect(html).toContain('href="/llms.txt"');
    expect(html).toContain('href="/index.json"');
    expect(html).toContain('href="/changes.json"');
    expect(html).toContain('href="/links.json"');
    expect(html).toContain('href="/llms-full.txt"');
    expect(html).toContain('href="/invite.md"');
    expect(html).toContain('href="/kb/now/article.md"');
    expect(html).toContain('href="/kb/projects/example/article.md"');

    // Full 64-hex key should only appear in footer <details>, not in status bar/header
    const passport = AgentPassportSchema.parse(
      JSON.parse(await readFile(path.join(dir, "dist/.well-known/agent.json"), "utf8")),
    );
    const headerSlice = html.slice(0, html.indexOf("</header>"));
    expect(headerSlice).not.toContain(passport.id);
    expect(headerSlice).toContain(`${passport.id.slice(0, 16)}…`);
    expect(html.slice(html.indexOf("<details"))).toContain(passport.id);

    // No noisy (now, now) [now] metadata
    expect(html).not.toContain("(now, now)");
    expect(html).not.toContain("[now]");
    expect(html).toContain("full.md");
    expect(html).toContain("tok</a>");
  });

  it("auto-detects Russian UI, renders clean Markdown lists/inline formatting, and blocks XSS in index.html", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "Игорь",
      handle: "igor",
      baseUrl: "https://igor.workers.dev",
      noGit: true,
      now: new Date("2026-12-10T10:00:00.000Z"),
    });

    // Update config with Cyrillic offers/asks & XSS payload
    const cfgPath = path.join(dir, "agent.config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf8"));
    cfg.offers = ["Настройка **агентских** харнессов и `CLI`"];
    cfg.asks = ["Тестирование MVP и <script>alert(1)</script>"];
    await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");

    // Write Russian kb/now.md with bullet list, bold, inline code, and malicious link
    await writeFile(
      path.join(dir, "kb", "now.md"),
      [
        "# Сейчас (Now)",
        "",
        "Обновлено: 2026-12-10.",
        "",
        "## Актуальный фокус",
        "- Первый живой узел **Agentroll** на `Cloudflare Workers`.",
        "- Ссылка на [документацию](/llms.txt) и [злой скрипт](javascript:alert(1)).",
        "- Тест XSS: **<img src=x onerror=alert(1)>**",
        "",
      ].join("\n"),
      "utf8",
    );

    // Write Russian invite.md with inline markdown
    await writeFile(
      path.join(dir, "invite.md"),
      [
        "# Живые личные базы знаний",
        "",
        "Работает поверх **открытых стандартов** (`llms.txt`, `.md`).",
        "",
        "---",
        "",
        "## Подробности",
        "Скрытый раздел.",
        "",
      ].join("\n"),
      "utf8",
    );

    await buildNode({ dir, timestamp: "2026-12-10T10:00:00.000Z" });
    const html = await readFile(path.join(dir, "dist/index.html"), "utf8");

    // Russian interface auto-detection & 3-level header with invite tagline (not duplicated in Overview)
    expect(html).toContain('<html lang="ru">');
    expect(html).toContain("<title>@igor // Agentroll — Игорь</title>");
    expect(html).toContain(`// ЛИЧНЫЙ УЗЕЛ AGENTROLL · v${PROTOCOL_VERSION}`);
    expect(html).toContain(
      '<h1><span class="hero-handle" dir="ltr">@igor</span> <span class="hero-slash">//</span> <span data-i18n="heroNodeLabel">БАЗА ЗНАНИЙ</span></h1>',
    );
    expect(html).toContain(
      '<span data-i18n="operatorLabel">Оператор:</span> <strong>Игорь</strong>',
    );
    expect(html).toContain('<span class="hero-tagline">Живые личные базы знаний</span>');
    expect(html).not.toContain('<h3 class="overview-heading">');
    expect(html).not.toContain("#ff2a6d");
    expect(html).toContain(
      '<div class="connect-badge" data-i18n="connectBadge">ГЛАВНОЕ ДЕЙСТВИЕ</div>',
    );
    expect(html).toContain(
      '<h2 class="connect-heading" data-i18n="connectHeading">Этот сайт сделан для твоего ИИ-агента</h2>',
    );
    expect(html).toContain("Не нужно разбирать всё вручную");
    expect(html).toContain("[ СКОПИРОВАТЬ ПРОМПТ ДЛЯ АГЕНТА ]");
    expect(html).toContain("[ Скопировать URL ]");
    expect(html).toContain("[ СКОПИРОВАНО ✓ ]");
    expect(html).toContain("НИЖЕ: ЧТО ПРОЧИТАЕТ ТВОЙ АГЕНТ (ПРЕДПРОСМОТР УЗЛА)");
    expect(html).toContain("// СЕЙЧАС");
    expect(html).toContain("// БАЗА ЗНАНИЙ");
    expect(html).toContain("// ЧЕМ ПОМОГУ");
    expect(html).toContain("// ЧТО ИЩУ");
    expect(html).toContain("// ПРОТОКОЛ И ЭНДПОИНТЫ");
    expect(html).toContain("Изучи узел https://igor.workers.dev");

    // Clean Markdown rendering (no raw ** and bullets converted to <ul><li>)
    expect(html).not.toContain("**Agentroll**");
    expect(html).not.toContain("**открытых стандартов**");
    expect(html).toContain("<strong>Agentroll</strong>");
    expect(html).toContain("<code>Cloudflare Workers</code>");
    expect(html).toContain("<strong>открытых стандартов</strong>");
    expect(html).toContain('<ul class="md-list">');
    expect(html).toContain("<li>Первый живой узел <strong>Agentroll</strong>");
    expect(html).toContain('<a href="/llms.txt">документацию</a>');

    // Strict XSS escaping & URL sanitization
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("<strong>&lt;img src=x onerror=alert(1)&gt;</strong>");
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).toContain('<a href="#">злой скрипт</a>');
  });

  it("renders inline and block markdown helpers safely and detects interface language accurately", () => {
    expect(renderInlineMarkdown("Use **bold** and `<b>code</b>`")).toBe(
      "Use <strong>bold</strong> and <code>&lt;b&gt;code&lt;/b&gt;</code>",
    );
    expect(renderInlineMarkdown("[Safe](https://example.com) and [Bad](javascript:void(0))")).toBe(
      '<a href="https://example.com" rel="noopener noreferrer">Safe</a> and <a href="#">Bad</a>',
    );

    // Glued single-line bullets are split into <ul><li>
    const glued = renderMarkdownFragment(
      "- Первый пункт **важно**. - Второй пункт `ok`.",
    );
    expect(glued).toContain('<ul class="md-list">');
    expect(glued).toContain("<li>Первый пункт <strong>важно</strong>.</li>");
    expect(glued).toContain("<li>Второй пункт <code>ok</code>.</li>");

    expect(
      detectInterfaceLang({
        passport: { name: "Игорь", offers: [], asks: [] },
        index: { entries: [] },
      }),
    ).toBe("ru");
    expect(
      detectInterfaceLang({
        passport: { name: "Alice", offers: ["Rust"], asks: ["Feedback"] },
        index: { entries: [] },
      }),
    ).toBe("en");
  });

  it("generates default favicon.svg, links it in index.html, and supports custom favicon.svg / favicon.ico", async () => {
    const dir = await makeTempDir("agentroll-favicon-");
    await initNode({
      dir,
      name: "Favicon Node",
      handle: "favicon-node",
      baseUrl: "https://favicon.example.com",
    });

    // 1. Default build: generates dist/favicon.svg and links it in <head>
    const defaultResult = await buildNode({
      dir,
      timestamp: "2026-04-06T00:00:00Z",
    });
    expect(defaultResult.filesWritten).toContain("favicon.svg");
    expect(defaultResult.filesWritten).not.toContain("favicon.ico");

    const generatedFavicon = await readFile(path.join(dir, "dist/favicon.svg"), "utf8");
    expect(generatedFavicon).toBe(DEFAULT_FAVICON_SVG);
    expect(generatedFavicon).toContain('viewBox="0 0 64 64"');
    expect(generatedFavicon).toContain("#07090d");
    expect(generatedFavicon).toContain("#fcee0a");
    expect(generatedFavicon).toContain("#38e8ff");

    const indexHtml = await readFile(path.join(dir, "dist/index.html"), "utf8");
    expect(indexHtml).toContain(
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg" sizes="any">',
    );
    expect(indexHtml).toContain('<meta name="theme-color" content="#07090d">');
    expect(await exists(path.join(dir, "dist/favicon.ico"))).toBe(false);

    // 2. Custom favicon.svg and optional favicon.ico in node root
    const customSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#123456"/></svg>\n';
    const customIco = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]);
    await writeFile(path.join(dir, "favicon.svg"), customSvg, "utf8");
    await writeFile(path.join(dir, "favicon.ico"), customIco);

    const customResult = await buildNode({
      dir,
      timestamp: "2026-04-06T00:00:00Z",
    });
    expect(customResult.filesWritten).toContain("favicon.svg");
    expect(customResult.filesWritten).toContain("favicon.ico");

    const copiedSvg = await readFile(path.join(dir, "dist/favicon.svg"), "utf8");
    expect(copiedSvg).toBe(customSvg);

    const copiedIco = await readFile(path.join(dir, "dist/favicon.ico"));
    expect(copiedIco.equals(customIco)).toBe(true);
  });

  it("creates starter AGENTROLL.md on init, preserves existing without --force, and never copies it to dist/", async () => {
    // 1. Fresh init creates AGENTROLL.md and build does not publish it to dist/
    const freshDir = await makeTempDir();
    const freshInit = await initNode({
      dir: freshDir,
      name: "Guide Node",
      handle: "guide-node",
      baseUrl: "https://guide.example.com",
      noGit: true,
    });

    expect(freshInit.createdFiles).toContain("AGENTROLL.md");
    const guide = await readFile(path.join(freshDir, "AGENTROLL.md"), "utf8");
    expect(guide).toContain("Agentroll Authoring Guide");
    expect(guide).toContain("L0 / L1 / L2");
    expect(guide).toContain("Anti-Slop");
    expect(guide).toContain("Signal over Routine");
    expect(guide).toContain("DLP");
    expect(guide).toContain(".agentroll/denylist.txt");
    expect(guide).toContain("Privacy & Fact Audit");

    const buildResult = await buildNode({
      dir: freshDir,
      timestamp: "2026-12-28T00:00:00Z",
    });
    expect(buildResult.filesWritten).not.toContain("AGENTROLL.md");
    expect(await exists(path.join(freshDir, "dist", "AGENTROLL.md"))).toBe(false);

    // 2. Pre-existing AGENTROLL.md is preserved without --force, and overwritten with --force
    const preseededDir = await makeTempDir();
    const customGuide = "# Custom Local Agentroll Guide\n";
    await writeFile(path.join(preseededDir, "AGENTROLL.md"), customGuide, "utf8");

    const preservedInit = await initNode({
      dir: preseededDir,
      name: "Preseeded Node",
      handle: "preseeded-node",
      baseUrl: "https://preseeded.example.com",
      noGit: true,
    });
    expect(preservedInit.createdFiles).not.toContain("AGENTROLL.md");
    expect(await readFile(path.join(preseededDir, "AGENTROLL.md"), "utf8")).toBe(customGuide);

    const forcedInit = await initNode({
      dir: preseededDir,
      name: "Preseeded Node",
      handle: "preseeded-node",
      baseUrl: "https://preseeded.example.com",
      noGit: true,
      force: true,
    });
    expect(forcedInit.createdFiles).toContain("AGENTROLL.md");
    expect(await readFile(path.join(preseededDir, "AGENTROLL.md"), "utf8")).toContain(
      "Agentroll Authoring Guide",
    );
  });
});
