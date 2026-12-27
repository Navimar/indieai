import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildNode } from "./build.js";
import {
  DlpViolationError,
  calculateShannonEntropy,
  formatDlpFindings,
  loadNodeDenylist,
  parseDenylistContent,
  scanContentForDlp,
  scanFilesForDlp,
  scanNodeForDlp,
} from "./dlp.js";
import { initNode } from "./init.js";

describe("DLP scanner", () => {
  it("passes clean technical markdown, protocol pubkeys, URLs, and safe placeholders", () => {
    const validPubkeyHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const cleanFiles = [
      {
        file: "kb/projects/my-game/article.md",
        content: [
          "# Tactical Roguelike v10.0.1.2",
          "",
          "Built with Godot 4.3 and TypeScript. See https://example.com/builds/game-v0.4.zip for the demo.",
          "UUID for tracking: 550e8400-e29b-41d4-a716-446655440000",
          "Identifier: generateSerializedEd25519KeyPair and hashcash-sha256-v1.",
          "",
          "```bash",
          "NODE_ENV=production",
          "PORT=3000",
          "OPENAI_API_KEY=<your-openai-key>",
          "Authorization: Bearer YOUR_TOKEN_HERE",
          "api_key: placeholder_value_here",
          "```",
        ].join("\n"),
      },
      {
        file: "links.json",
        content: JSON.stringify(
          {
            updated_at: "2026-12-06T10:00:00Z",
            links: [
              {
                url: "https://friend.workers.dev",
                kind: "agent-node",
                relation: "friend",
                pubkey: `ed25519:${validPubkeyHex}`,
                tags: ["gamedev", "rust"],
                note: "Trusted collaborator.",
                added_at: "2026-12-05T10:00:00Z",
              },
            ],
          },
          null,
          2,
        ),
      },
      {
        file: "agent.config.json",
        content: JSON.stringify(
          {
            protocol_version: "0.1.0",
            name: "Clean Node",
            handle: "clean-node",
            base_url: "https://clean-node.workers.dev",
            offers: ["CLI tooling and deterministic static builds"],
            asks: ["Playtesters"],
            dlp: {
              allowlist: [
                {
                  rule: "private-ip",
                  path: "kb/notes/networking.md",
                  literal: "192.168.1.1",
                  reason: "Documentation example router IP",
                },
                {
                  rule: "local-path",
                  path: "kb/notes/setup.md",
                  literal: "/Users/example/demo",
                },
              ],
            },
          },
          null,
          2,
        ),
      },
    ];

    const result = scanFilesForDlp(cleanFiles);
    expect(result.passed).toBe(true);
    expect(result.filesScanned).toBe(3);
    expect(result.findings).toEqual([]);
  });

  it("detects AWS, GitHub, OpenAI, Anthropic, Cloudflare, JWT, Bearer, and generic secrets with exact line numbers", () => {
    const fakeAwsAccess = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const fakeAwsSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const fakeGhToken = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const fakeOpenAi = ["sk-proj-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const fakeAnthropic = ["sk-ant-api03-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    const fakeCfToken = ["cfat_", "1234567890abcdefGHIJKLMNOPQRSTUV"].join("");
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
      "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ",
      "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    ].join(".");

    const content = [
      "clean line",
      `aws: ${fakeAwsAccess}`,
      `aws_secret_access_key = ${fakeAwsSecret}`,
      `github: ${fakeGhToken}`,
      `openai: ${fakeOpenAi}`,
      `anthropic: ${fakeAnthropic}`,
      `cloudflare: ${fakeCfToken}`,
      `jwt: ${fakeJwt}`,
      "Authorization: Bearer mF_9.B5f-4.1JqM9876543210abcdef",
      'client_secret = "s3cr3tValu3ThatShouldNeverLeak"',
    ].join("\n");

    const findings = scanContentForDlp("kb/notes/leaks.md", content);
    const byLine = new Map<number, string[]>();
    for (const f of findings) {
      byLine.set(f.line, [...(byLine.get(f.line) ?? []), f.rule]);
    }

    expect(byLine.get(2)).toContain("aws-access-key");
    expect(byLine.get(3)).toContain("aws-secret-key");
    expect(byLine.get(4)).toContain("github-token");
    expect(byLine.get(5)).toContain("openai-key");
    expect(byLine.get(6)).toContain("anthropic-key");
    expect(byLine.get(7)).toContain("cloudflare-token");
    expect(byLine.get(8)).toContain("jwt-token");
    expect(byLine.get(9)).toContain("bearer-token");
    expect(byLine.get(10)).toContain("generic-secret");

    // Secrets are redacted in the reported match preview
    const formatted = formatDlpFindings(findings);
    expect(formatted).not.toContain(fakeOpenAi);
    expect(formatted).not.toContain(fakeAnthropic);
    expect(formatted).toContain("kb/notes/leaks.md:5:");
  });

  it("detects PEM private keys, .env patterns, credential URLs, high-entropy strings, private IPs, and local paths", () => {
    const highEntropyToken = "9xK4mQ2pL7vN8wR3tY6zB5cF1hJ0dG4sA";
    expect(calculateShannonEntropy(highEntropyToken)).toBeGreaterThanOrEqual(4.3);

    const content = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "DATABASE_URL=postgres://admin:supersecret99@db.internal:5432/prod",
      "export MY_SERVICE_TOKEN=prod_live_9876543210",
      `mystery_value: ${highEntropyToken}`,
      "internal server at 192.168.1.42 and 10.24.0.8 and 172.16.5.10 and 127.0.0.1 and 100.64.12.9",
      "ipv6 link-local fe80::1a2b:3c4d",
      "mac path: /Users/alice/Developer/secret-project",
      "linux path: /home/bob/.config/credentials",
      "windows path: C:\\Users\\carol\\Documents\\keys",
    ].join("\n");

    const findings = scanContentForDlp("kb/notes/infra.md", content);
    const rules = new Set(findings.map((f) => f.rule));

    expect(rules.has("private-key-pem")).toBe(true);
    expect(rules.has("env-secret")).toBe(true);
    expect(rules.has("credential-url")).toBe(true);
    expect(rules.has("high-entropy")).toBe(true);
    expect(rules.has("private-ip")).toBe(true);
    expect(rules.has("local-path")).toBe(true);

    const ipMatches = findings.filter((f) => f.rule === "private-ip").map((f) => f.match);
    expect(ipMatches).toEqual(
      expect.arrayContaining([
        "192.168.1.42",
        "10.24.0.8",
        "172.16.5.10",
        "127.0.0.1",
        "100.64.12.9",
        "fe80::1a2b:3c4d",
      ]),
    );

    const pathMatches = findings.filter((f) => f.rule === "local-path").map((f) => f.match);
    expect(pathMatches).toEqual(
      expect.arrayContaining([
        "/Users/alice/Developer/secret-project",
        "/home/bob/.config/credentials",
        "C:\\Users\\carol\\Documents\\keys",
      ]),
    );
  });

  it("supports string and scoped object allowlists without leaking across files", () => {
    const files = [
      { file: "kb/notes/net.md", content: "Router example: 192.168.1.1 and /Users/demo/box\n" },
      { file: "kb/projects/app/article.md", content: "Leaked router: 192.168.1.1\n" },
    ];

    const result = scanFilesForDlp(files, {
      allowlist: [
        {
          rule: "private-ip",
          path: "kb/notes/net.md",
          literal: "192.168.1.1",
          reason: "Example IP in networking guide",
        },
        "/Users/demo/box",
      ],
    });

    expect(result.passed).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      file: "kb/projects/app/article.md",
      line: 1,
      rule: "private-ip",
      match: "192.168.1.1",
    });
  });

  it("still catches secrets inside agent.config.json outside the dlp section", () => {
    const configWithLeak = JSON.stringify(
      {
        protocol_version: "0.1.0",
        name: "My Node",
        handle: "mynode",
        base_url: "https://mynode.workers.dev",
        offers: ["Reach me at /Users/igor/private-folder"],
        dlp: {
          allowlist: [{ literal: "192.168.0.1" }],
        },
      },
      null,
      2,
    );

    const findings = scanContentForDlp("agent.config.json", configWithLeak);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      file: "agent.config.json",
      rule: "local-path",
      match: "/Users/igor/private-folder",
    });
  });
});

describe("DLP local denylist (.agentroll/denylist.txt)", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "agentroll-dlp-denylist-"));
    tempDirs.push(dir);
    return dir;
  }

  async function pathExists(p: string): Promise<boolean> {
    try {
      await access(p);
      return true;
    } catch {
      return false;
    }
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses denylist lines: ignores blanks, comments, short (<3 char) terms, and deduplicates case-insensitively", () => {
    const raw = [
      "# Private NDA terms",
      "",
      "   ",
      "ab",
      " x ",
      "NDA",
      "nda",
      "  Project Phoenix  ",
      "# another comment",
      "internal.corp.ru",
      "ООО Ромашка",
    ].join("\n");

    expect(parseDenylistContent(raw)).toEqual([
      "NDA",
      "Project Phoenix",
      "internal.corp.ru",
      "ООО Ромашка",
    ]);
  });

  it("matches case-insensitively with word boundaries for short ASCII words and clean matching for phrases, domains, and Cyrillic", () => {
    const denylist = ["nda", "Project Phoenix", "internal.corp.ru", "ООО Ромашка", "Иванов"];
    const content = [
      "This standard calendar has no issues on Monday.",
      "Under NDA we built a tool.",
      "Leaked phrase: project phoenix roadmap.",
      "Leaked domain: https://api.INTERNAL.CORP.RU/v1/health",
      "Client: ооо ромашка и консультант Иванова.",
    ].join("\n");

    const findings = scanContentForDlp("kb/notes/draft.md", content, { denylist });

    // Line 1 ("standard", "calendar", "Monday") must NOT trigger "nda"
    expect(findings.filter((f) => f.line === 1)).toEqual([]);

    const lines = findings.map((f) => f.line);
    expect(lines).toEqual([2, 3, 4, 5, 5]);
    for (const f of findings) {
      expect(f.rule).toBe("custom-denylist");
      expect(f.match).toMatch(/^.\*\*\*$/);
    }

    // Masked output must never leak the private words into build logs
    const formatted = formatDlpFindings(findings);
    expect(formatted.toLowerCase()).not.toContain("nda");
    expect(formatted.toLowerCase()).not.toContain("phoenix");
    expect(formatted.toLowerCase()).not.toContain("internal.corp.ru");
    expect(formatted.toLowerCase()).not.toContain("ромашка");
    expect(formatted.toLowerCase()).not.toContain("иванов");
  });

  it("cannot be bypassed by public agent.config.json allowlist entries", () => {
    const findings = scanContentForDlp(
      "kb/notes/net.md",
      "Router 192.168.1.1 used by SecretClientCorp",
      {
        allowlist: ["192.168.1.1"],
        denylist: ["SecretClientCorp"],
      },
    );

    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      rule: "custom-denylist",
      line: 1,
      match: "S***",
    });
  });

  it("does not fail when .agentroll/denylist.txt is missing", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "No Denylist Node",
      handle: "no-denylist",
      baseUrl: "https://no-denylist.example.com",
      noGit: true,
    });

    expect(await loadNodeDenylist(dir)).toEqual([]);
    const scanResult = await scanNodeForDlp(dir);
    expect(scanResult.passed).toBe(true);

    const buildResult = await buildNode({ dir, timestamp: "2026-12-28T00:00:00Z" });
    expect(buildResult.filesWritten.length).toBeGreaterThan(0);
  });

  it("blocks agentroll build before writing dist/ on denylist match and masks the term in error output", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "Denylist Guard Node",
      handle: "denylist-guard",
      baseUrl: "https://denylist-guard.example.com",
      noGit: true,
    });

    await mkdir(path.join(dir, ".agentroll"), { recursive: true });
    await writeFile(
      path.join(dir, ".agentroll", "denylist.txt"),
      [
        "# Private client codenames",
        "HyperionClient",
        "internal.secret.local",
        "ab",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      path.join(dir, "kb", "projects", "example", "article.md"),
      "# Example\n\nAccidentally mentioned hyperionclient here.\n",
      "utf8",
    );

    let caught: unknown;
    try {
      await buildNode({ dir, timestamp: "2026-12-28T00:00:00Z" });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DlpViolationError);
    const dlpErr = caught as DlpViolationError;
    expect(dlpErr.findings).toHaveLength(1);
    expect(dlpErr.findings[0]).toMatchObject({
      rule: "custom-denylist",
      file: "kb/projects/example/article.md",
      line: 3,
      match: "h***",
    });
    expect(dlpErr.message.toLowerCase()).not.toContain("hyperionclient");
    // dist/ must NOT be created when DLP fails
    expect(await pathExists(path.join(dir, "dist"))).toBe(false);
  });

  it("allows clean build when .agentroll/denylist.txt has no matches and never publishes denylist.txt to dist/", async () => {
    const dir = await makeTempDir();
    await initNode({
      dir,
      name: "Clean Denylist Node",
      handle: "clean-denylist",
      baseUrl: "https://clean-denylist.example.com",
      noGit: true,
    });

    await mkdir(path.join(dir, ".agentroll"), { recursive: true });
    await writeFile(
      path.join(dir, ".agentroll", "denylist.txt"),
      "# Private terms\nTopSecretCodename\n",
      "utf8",
    );

    const buildResult = await buildNode({ dir, timestamp: "2026-12-28T00:00:00Z" });
    expect(buildResult.filesWritten).not.toContain(".agentroll/denylist.txt");
    expect(await pathExists(path.join(dir, "dist", ".agentroll", "denylist.txt"))).toBe(false);
  });
});
