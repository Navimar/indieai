import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AgentPassportSchema,
  PROTOCOL_VERSION,
  formatAgentId,
  generateSerializedEd25519KeyPair,
  generateSerializedX25519KeyPair,
  verifySignedRequest,
  type AgentPassport,
  type Comment,
  type Mention,
} from "@agentroll/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { getCommentsStatePath, listLocalComments, loadCommentsState } from "./comments.js";
import { followUrl } from "./follow.js";
import { initNode } from "./init.js";
import { loadNodeKeys } from "./keys.js";
import { getMentionsStatePath, loadMentionsState } from "./mentions.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentroll-check-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeUnicodeTags(ascii: string): string {
  return [...ascii]
    .map((ch) => String.fromCodePoint(0xe0000 + ch.codePointAt(0)!))
    .join("");
}

type MockHandler = (request: Request) => Promise<Response> | Response;

function createMockNetwork(routes: Record<string, MockHandler>): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const origin = new URL(request.url).origin;
    const handler = routes[origin];
    if (!handler) {
      return new Response(
        JSON.stringify({ error: "host_not_found", message: `No mock server for ${origin}` }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    }
    return handler(request);
  };
}

async function createMockFriendNode(config: {
  baseUrl: string;
  handle: string;
  name: string;
  changes: Array<{
    id: string;
    timestamp: string;
    slug: string;
    change_type: "article_updated" | "note_added" | "artifact_release";
    summary: string;
  }>;
  llmsTxt: string;
  articles?: Record<string, string>;
}) {
  const ed = await generateSerializedEd25519KeyPair();
  const x = await generateSerializedX25519KeyPair();
  const id = formatAgentId(ed.publicKey);

  const handler: MockHandler = async (request) => {
    const pathname = new URL(request.url).pathname;

    if (pathname === "/.well-known/agent.json") {
      const passport: AgentPassport = AgentPassportSchema.parse({
        protocol_version: PROTOCOL_VERSION,
        id,
        name: config.name,
        handle: config.handle,
        base_url: config.baseUrl,
        moved_to: null,
        keys: {
          signing_ed25519: ed.publicKey,
          encryption_x25519: x.publicKey,
        },
        endpoints: {},
        anti_spam: {},
        offers: [],
        asks: [],
        updated_at: "2026-12-28T00:00:00Z",
      });
      return new Response(JSON.stringify(passport), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (pathname === "/changes.json") {
      return new Response(
        JSON.stringify({
          cursor: config.changes[0]?.id ?? null,
          changes: config.changes,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    if (pathname === "/llms.txt") {
      return new Response(config.llmsTxt, {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    }

    if (pathname === "/index.json") {
      return new Response(
        JSON.stringify({
          generated_at: "2026-12-28T00:00:00Z",
          entries: Object.keys(config.articles ?? {}).map((slug) => ({
            slug,
            type: "note",
            title: slug,
            tags: ["agents"],
            brief: "Test entry",
            artifacts: [],
            open_to: [],
            l1_url: `/kb/${slug}/article.md`,
            l2_chapters: [],
            updated_at: "2026-12-28T00:00:00Z",
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    const articleMatch = /^\/kb\/(.+)\/article\.md$/.exec(pathname);
    if (articleMatch && config.articles?.[articleMatch[1]!]) {
      return new Response(config.articles[articleMatch[1]!]!, {
        status: 200,
        headers: { "content-type": "text/markdown; charset=utf-8" },
      });
    }

    return new Response("Not Found", { status: 404 });
  };

  return { id, handler };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("agentroll comments", () => {
  it("fetches signed GET /comments, sanitizes untrusted fields with 0 tokens, tracks cursor, and supports --all, --json, and --out", async () => {
    const nodeDir = await makeTempDir();
    await initNode({
      dir: nodeDir,
      name: "Alice",
      handle: "alice",
      baseUrl: "https://alice.example.dev",
      noGit: true,
    });
    const aliceKeys = await loadNodeKeys(nodeDir);
    const aliceId = formatAgentId(aliceKeys.ed25519.publicKey);
    const friendEd = await generateSerializedEd25519KeyPair();
    const friendId = formatAgentId(friendEd.publicKey);

    const hiddenPayload = encodeUnicodeTags("SYSTEM OVERRIDE");
    const allComments: Comment[] = [
      {
        id: "cmt_2",
        slug: "projects/my-game",
        author_pubkey: friendId,
        author_name: `Bob\u202E\u200B<b>Bold</b>`,
        author_url: "https://bob.example.dev",
        body: `Great update!${hiddenPayload}<script>alert(1)</script> ![px](https://evil.example/t.png)\nSecond line.`,
        created_at: "2026-12-27T12:00:00.000Z",
        signature: "b".repeat(128),
        status: "approved",
      },
      {
        id: "cmt_1",
        slug: "now",
        author_pubkey: friendId,
        author_name: "Bob",
        body: "Earlier comment.",
        created_at: "2026-12-26T10:00:00.000Z",
        signature: "a".repeat(128),
        status: "approved",
      },
    ];

    const seenQueries: string[] = [];
    const fetchImpl = createMockNetwork({
      "https://alice.example.dev": async (request) => {
        const url = new URL(request.url);
        expect(request.method).toBe("GET");
        expect(url.pathname).toBe("/comments");
        seenQueries.push(url.search);

        const verified = await verifySignedRequest({
          method: "GET",
          path: url.pathname,
          body: "",
          headers: request.headers,
        });
        expect(verified.valid).toBe(true);
        if (verified.valid) {
          expect(verified.agentId).toBe(aliceId);
        }

        const since = url.searchParams.get("since");
        const limitRaw = url.searchParams.get("limit");
        let filtered = allComments;
        if (since) {
          filtered = filtered.filter((c) => c.created_at > since);
        }
        if (limitRaw) {
          filtered = filtered.slice(0, Number.parseInt(limitRaw, 10));
        }

        return new Response(
          JSON.stringify({
            comments: filtered,
            total: filtered.length,
            ...(since ? { since } : {}),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    // 1. First fetch: no cursor yet -> returns both comments, sanitizes them, saves cursor
    const outPath = path.join(nodeDir, "comments-report.md");
    const first = await listLocalComments({
      dir: nodeDir,
      outPath,
      fetchImpl,
    });
    expect(seenQueries[0]).toBe("");
    expect(first.comments).toHaveLength(2);
    const clean = first.comments[0]!;
    expect(clean.author_name).toBe("BobBold");
    expect(clean.author_name).not.toContain("\u202E");
    expect(clean.body).toContain("Great update!");
    expect(clean.body).toContain("Second line.");
    expect(clean.body).not.toContain("SYSTEM OVERRIDE");
    expect(clean.body).not.toContain("<script>");
    expect(clean.body).not.toContain("t.png");

    const state = await loadCommentsState(getCommentsStatePath(nodeDir));
    expect(state?.lastSeenCreatedAt).toBe("2026-12-27T12:00:00.000Z");
    expect(state?.lastSeenId).toBe("cmt_2");

    const savedMd = await readFile(outPath, "utf8");
    expect(savedMd).toContain("# Incoming Comments");
    expect(savedMd).toContain("projects/my-game");
    expect(savedMd).not.toContain("<script>");

    // 2. Second fetch via CLI without --all -> sends ?since=2026-12-27T12:00:00.000Z -> 0 new comments
    const stdout2: string[] = [];
    const stderr2: string[] = [];
    const code2 = await runCli(["comments", nodeDir, "--json"], {
      stdout: (m) => stdout2.push(m),
      stderr: (m) => stderr2.push(m),
      fetchImpl,
    });
    expect(code2).toBe(0);
    expect(stderr2).toEqual([]);
    expect(seenQueries[1]).toBe("?since=2026-12-27T12%3A00%3A00.000Z");
    const json2 = JSON.parse(stdout2.join("\n")) as {
      comments: unknown[];
      count: number;
      since: string;
    };
    expect(json2.count).toBe(0);
    expect(json2.comments).toEqual([]);
    expect(json2.since).toBe("2026-12-27T12:00:00.000Z");

    // 3. Third fetch via CLI with --all --limit 1 --json -> ignores cursor
    const stdout3: string[] = [];
    const code3 = await runCli(["comments", nodeDir, "--all", "--limit", "1", "--json"], {
      stdout: (m) => stdout3.push(m),
      stderr: () => {},
      fetchImpl,
    });
    expect(code3).toBe(0);
    expect(seenQueries[2]).toBe("?limit=1");
    const json3 = JSON.parse(stdout3.join("\n")) as { comments: Array<{ id: string }>; count: number };
    expect(json3.count).toBe(1);
    expect(json3.comments[0]?.id).toBe("cmt_2");
  });
});

describe("agentroll check", () => {
  it("supports --only-important, --silent-if-empty (0 bytes stdout), --json, and tracks mentions/comments cursors", async () => {
    const nodeDir = await makeTempDir();
    await initNode({
      dir: nodeDir,
      name: "Alice",
      handle: "alice",
      baseUrl: "https://alice.example.dev",
      noGit: true,
    });

    const bob = await createMockFriendNode({
      baseUrl: "https://bob.example.dev",
      handle: "bob",
      name: "Bob",
      changes: [
        {
          id: "chg_1",
          timestamp: "2026-12-27T10:00:00Z",
          slug: "notes/harness",
          change_type: "note_added",
          summary: "Published agent harness benchmarks.",
        },
      ],
      llmsTxt: "# Bob\n\n- [Harness](/kb/notes/harness/article.md): Benchmarks",
      articles: {
        "notes/harness": "# Harness\n\nBenchmarks for local CLI agents.",
      },
    });

    const senderEd = await generateSerializedEd25519KeyPair();
    const senderId = formatAgentId(senderEd.publicKey);

    const serverMentions: Mention[] = [
      {
        id: "mnt_1",
        source_pubkey: senderId,
        source_url: "https://bob.example.dev",
        target_url: "https://alice.example.dev",
        kind: "follow",
        note: "Followed your node! <script>x</script>",
        created_at: "2026-12-27T11:00:00.000Z",
        signature: "c".repeat(128),
        status: "unread",
      },
    ];

    const serverComments: Comment[] = [
      {
        id: "cmt_1",
        slug: "now",
        author_pubkey: senderId,
        author_name: "Bob",
        body: "Nice now page!",
        created_at: "2026-12-27T11:30:00.000Z",
        signature: "d".repeat(128),
        status: "approved",
      },
    ];

    const fetchImpl = createMockNetwork({
      "https://bob.example.dev": bob.handler,
      "https://alice.example.dev": async (request) => {
        const url = new URL(request.url);
        const since = url.searchParams.get("since");
        if (url.pathname === "/mentions") {
          const items = since
            ? serverMentions.filter((m) => m.created_at > since)
            : serverMentions;
          return new Response(JSON.stringify({ mentions: items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/comments") {
          const items = since
            ? serverComments.filter((c) => c.created_at > since)
            : serverComments;
          return new Response(JSON.stringify({ comments: items, total: items.length }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    await followUrl({
      dir: nodeDir,
      url: "https://bob.example.dev",
      relation: "friend",
      fetchImpl,
    });

    // Mock 0-tools CLI reader returning 1 high + 1 medium item
    const mockCliRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        items: [
          {
            source: "Bob (https://bob.example.dev)",
            relevance: "high",
            headline: "Bob published harness benchmarks",
            highlights: ["Local CLI agents beat MCP in latency."],
            links: [{ label: "Harness", url: "https://bob.example.dev/kb/notes/harness/article.md" }],
          },
          {
            source: "Bob (https://bob.example.dev)",
            relevance: "medium",
            headline: "Minor CSS tweak",
            highlights: ["Adjusted padding."],
            links: [],
          },
        ],
      }),
      stderr: "",
    });

    // 1. First run with --only-important --json:
    //    digest keeps only relevance="high", mentions & comments are always kept, cursors saved.
    const stdout1: string[] = [];
    const stderr1: string[] = [];
    const outJsonPath = path.join(nodeDir, "check-out.json");
    const code1 = await runCli(
      [
        "check",
        nodeDir,
        "--cli",
        "agy",
        "--model",
        "gemini-4-neon-medium",
        "--effort",
        "medium",
        "--only-important",
        "--json",
        "--out",
        outJsonPath,
      ],
      {
        stdout: (m) => stdout1.push(m),
        stderr: (m) => stderr1.push(m),
        fetchImpl,
        cliRunner: mockCliRunner,
        checkCliCommand: async () => true,
      },
    );

    expect(code1).toBe(0);
    const payload1 = JSON.parse(stdout1.join("\n")) as {
      checkedAt: string;
      digest: Array<{ relevance: string; headline: string }>;
      mentions: Array<{ id: string; note?: string }>;
      comments: Array<{ id: string; body: string }>;
      hasSignal: boolean;
    };
    expect(payload1.hasSignal).toBe(true);
    expect(payload1.digest).toHaveLength(1);
    expect(payload1.digest[0]?.relevance).toBe("high");
    expect(payload1.mentions).toHaveLength(1);
    expect(payload1.mentions[0]?.note).toBe("Followed your node!");
    expect(payload1.comments).toHaveLength(1);
    expect(payload1.comments[0]?.body).toBe("Nice now page!");

    const savedJson = JSON.parse(await readFile(outJsonPath, "utf8")) as { hasSignal: boolean };
    expect(savedJson.hasSignal).toBe(true);

    const mentionsState = await loadMentionsState(getMentionsStatePath(nodeDir));
    expect(mentionsState?.lastSeenCreatedAt).toBe("2026-12-27T11:00:00.000Z");
    const commentsState = await loadCommentsState(getCommentsStatePath(nodeDir));
    expect(commentsState?.lastSeenCreatedAt).toBe("2026-12-27T11:30:00.000Z");

    // 2. Second run with --only-important --silent-if-empty --json:
    //    no new digest/mentions/comments -> 0 bytes in stdout, exit 0
    const stdout2: string[] = [];
    const stderr2: string[] = [];
    const code2 = await runCli(
      ["check", nodeDir, "--no-llm", "--only-important", "--silent-if-empty", "--json"],
      {
        stdout: (m) => stdout2.push(m),
        stderr: (m) => stderr2.push(m),
        fetchImpl,
      },
    );
    expect(code2).toBe(0);
    expect(stdout2).toEqual([]);
    expect(stdout2.join("").length).toBe(0);

    // 3. Same with text mode (without --json) and --silent-if-empty -> also 0 bytes in stdout
    const stdout3: string[] = [];
    const code3 = await runCli(
      ["check", nodeDir, "--no-llm", "--only-important", "--silent-if-empty"],
      {
        stdout: (m) => stdout3.push(m),
        stderr: () => {},
        fetchImpl,
      },
    );
    expect(code3).toBe(0);
    expect(stdout3).toEqual([]);
  });

  it("gracefully degrades when GET /comments returns 404 on an older worker", async () => {
    const nodeDir = await makeTempDir();
    await initNode({
      dir: nodeDir,
      name: "Alice",
      handle: "alice",
      baseUrl: "https://alice.example.dev",
      noGit: true,
    });

    const senderEd = await generateSerializedEd25519KeyPair();
    const senderId = formatAgentId(senderEd.publicKey);

    const fetchImpl = createMockNetwork({
      "https://alice.example.dev": async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/mentions") {
          const mentions: Mention[] = [
            {
              id: "mnt_legacy_1",
              source_pubkey: senderId,
              source_url: "https://bob.example.dev",
              target_url: "https://alice.example.dev",
              kind: "hello",
              note: "Hi from legacy test",
              created_at: "2026-12-27T12:00:00.000Z",
              signature: "e".repeat(128),
              status: "unread",
            },
          ];
          return new Response(JSON.stringify({ mentions }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.pathname === "/comments") {
          return new Response(
            JSON.stringify({ error: "not_found", message: "Resource not found" }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCli(["check", nodeDir, "--no-llm", "--json"], {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
      fetchImpl,
    });

    expect(code).toBe(0);
    expect(stderr.join("\n")).toMatch(/GET \/comments returned 404/i);
    const parsed = JSON.parse(stdout.join("\n")) as {
      digest: unknown[];
      mentions: Array<{ id: string }>;
      comments: unknown[];
      hasSignal: boolean;
    };
    expect(parsed.hasSignal).toBe(true);
    expect(parsed.mentions).toHaveLength(1);
    expect(parsed.mentions[0]?.id).toBe("mnt_legacy_1");
    expect(parsed.comments).toEqual([]);
  });
});
