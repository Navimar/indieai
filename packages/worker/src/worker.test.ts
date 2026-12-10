import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_HEADER_SIGNATURE,
  CommentsListResponseSchema,
  CreateCommentResponseSchema,
  createSignedHeaders,
  formatAgentId,
  generateSerializedEd25519KeyPair,
  PROTOCOL_VERSION,
  type IndexDocument,
  type TrustedHop1Document,
} from "@agentroll/protocol";
import {
  createWorker,
  DEFAULT_MAX_COMMENT_BODY_BYTES,
  type AssetsFetcher,
  type D1Database,
  type D1PreparedStatement,
  type D1Result,
  type WorkerEnv,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_SQL = readFileSync(
  resolve(__dirname, "../migrations/0001_init.sql"),
  "utf8",
);

/**
 * In-memory Cloudflare D1 adapter backed by Node's built-in `node:sqlite`.
 * Executes the real SQL migration (`migrations/0001_init.sql`) and queries.
 */
function createSqliteD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_SQL);

  const makeStatement = (
    query: string,
    boundValues: SQLInputValue[] = [],
  ): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return makeStatement(query, values as SQLInputValue[]);
    },
    async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
      const stmt = sqlite.prepare(query);
      const row = stmt.get(...boundValues) as Record<string, unknown> | undefined;
      if (!row) return null;
      if (colName !== undefined) {
        return (row[colName] as T | undefined) ?? null;
      }
      return row as T;
    },
    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(query);
      const info = stmt.run(...boundValues);
      return {
        results: [],
        success: true,
        meta: {
          changes: Number(info.changes),
          last_row_id: Number(info.lastInsertRowid),
        },
      };
    },
    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const stmt = sqlite.prepare(query);
      const rows = stmt.all(...boundValues) as T[];
      return {
        results: rows,
        success: true,
        meta: {},
      };
    },
  });

  const db: D1Database = {
    prepare(query: string) {
      return makeStatement(query);
    },
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[],
    ): Promise<D1Result<T>[]> {
      const results: D1Result<T>[] = [];
      for (const stmt of statements) {
        results.push(await stmt.all<T>());
      }
      return results;
    },
    async exec(query: string) {
      sqlite.exec(query);
      return { count: 1, duration: 0 };
    },
  };

  return { db, sqlite };
}

function createMemoryAssets(files: Record<string, string>): AssetsFetcher {
  return {
    async fetch(input: Request | URL | string): Promise<Response> {
      const req = input instanceof Request ? input : new Request(input);
      const pathname = new URL(req.url).pathname;
      if (Object.prototype.hasOwnProperty.call(files, pathname)) {
        const content = files[pathname]!;
        return new Response(req.method === "HEAD" ? null : content, {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("Not Found", { status: 404 });
    },
  };
}

async function createTestIdentity() {
  const pair = await generateSerializedEd25519KeyPair();
  return {
    publicKeyHex: pair.publicKey,
    privateKey: pair.privateKey,
    agentId: formatAgentId(pair.publicKey),
  };
}

async function setupFixture(options?: {
  nowMs?: number;
  maxBodyBytes?: number;
  extraAssets?: Record<string, string>;
  omitTrustedHop1Asset?: boolean;
  trustedHop1EnvVar?: string;
}) {
  const friend = await createTestIdentity();
  const secondFriend = await createTestIdentity();
  const stranger = await createTestIdentity();

  const indexDoc: IndexDocument = {
    generated_at: "2026-12-05T08:00:00Z",
    entries: [
      {
        slug: "now",
        type: "now",
        title: "Now",
        tags: ["focus"],
        brief: "Current focus and priorities.",
        artifacts: [],
        open_to: [],
        l1_url: "/kb/now/article.md",
        l2_chapters: [],
        updated_at: "2026-12-05T08:00:00Z",
      },
      {
        slug: "projects/my-game",
        type: "project",
        title: "Tactical Indie Game",
        tags: ["gamedev", "godot"],
        brief: "Turn-based tactical roguelike prototype.",
        artifacts: [],
        open_to: ["playtest"],
        l1_url: "/kb/projects/my-game/article.md",
        l2_url: "/kb/projects/my-game/full.md",
        l2_chapters: ["/kb/projects/my-game/full/architecture.md"],
        updated_at: "2026-12-05T08:00:00Z",
      },
      {
        slug: "notes/harness/v1",
        type: "harness",
        title: "Agent Harness Notes",
        tags: ["agents", "cli"],
        brief: "Deep nested slug test entry.",
        artifacts: [],
        open_to: [],
        l1_url: "/kb/notes/harness/v1/article.md",
        l2_chapters: [],
        updated_at: "2026-12-05T08:00:00Z",
      },
    ],
  };

  const trustedHop1: TrustedHop1Document = {
    generated_at: "2026-12-05T08:00:00Z",
    pubkeys: [friend.agentId, secondFriend.agentId],
    entries: [
      {
        pubkey: friend.agentId,
        url: "https://vasya.workers.dev",
        relation: "friend",
        tags: ["rust", "agents"],
      },
      {
        pubkey: secondFriend.agentId,
        url: "https://katya.workers.dev",
        relation: "trusted",
        tags: ["gamedev"],
      },
    ],
  };

  const assetFiles: Record<string, string> = {
    "/index.html": "<!doctype html><html><head><title>Igor</title></head><body><h1>Igor</h1></body></html>\n",
    "/.well-known/agent.json": JSON.stringify({ protocol_version: PROTOCOL_VERSION }),
    "/llms.txt": "# Igor's KB\n\n- /kb/projects/my-game/article.md\n",
    "/llms-full.txt": "# Full dump\n",
    "/index.json": JSON.stringify(indexDoc),
    "/changes.json": JSON.stringify({ cursor: null, changes: [] }),
    "/links.json": JSON.stringify({ updated_at: "2026-12-05T08:00:00Z", links: [] }),
    "/invite.md": "# Personal Knowledge Base Invite\n",
    "/kb/now/article.md": "# Now\n",
    "/kb/projects/my-game/article.md": "# Tactical Indie Game\n",
    "/kb/projects/my-game/full.md": "# Full Documentation\n",
    "/kb/projects/my-game/full/architecture.md": "# Architecture\n",
    "/kb/notes/harness/v1/article.md": "# Harness v1\n",
    "/wot-hop2.json": JSON.stringify({ pubkeys: [stranger.agentId] }),
    "/taste.md": "# Private taste profile\n",
    "/.keys/ed25519.key": "SECRET_DO_NOT_SERVE",
    ...(options?.omitTrustedHop1Asset
      ? {}
      : { "/trusted-hop1.json": JSON.stringify(trustedHop1) }),
    ...(options?.extraAssets ?? {}),
  };

  let currentTimeMs = options?.nowMs ?? Date.parse("2026-12-06T12:00:00Z");
  const { db, sqlite } = createSqliteD1();
  const env: WorkerEnv = {
    ASSETS: createMemoryAssets(assetFiles),
    DB: db,
    ...(options?.trustedHop1EnvVar !== undefined
      ? { TRUSTED_HOP1_JSON: options.trustedHop1EnvVar }
      : {}),
  };

  const worker = createWorker({
    now: () => currentTimeMs,
    maxBodyBytes: options?.maxBodyBytes,
  });

  return {
    worker,
    env,
    sqlite,
    friend,
    secondFriend,
    stranger,
    getNowMs: () => currentTimeMs,
    getNowSeconds: () => Math.floor(currentTimeMs / 1000),
    advanceTimeSeconds: (delta: number) => {
      currentTimeMs += delta * 1000;
    },
  };
}

describe("Cloudflare Worker v0.1", () => {
  describe("Static Assets and health routes", () => {
    it("serves markdown and JSON static assets with expected Content-Type and Cache-Control", async () => {
      const { worker, env } = await setupFixture();

      const cases: Array<{ path: string; contentType: string; cacheControl: string }> = [
        {
          path: "/",
          contentType: "text/html; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/index.html",
          contentType: "text/html; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/.well-known/agent.json",
          contentType: "application/json; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/llms.txt",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/llms-full.txt",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=300, s-maxage=3600",
        },
        {
          path: "/index.json",
          contentType: "application/json; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/changes.json",
          contentType: "application/json; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/links.json",
          contentType: "application/json; charset=utf-8",
          cacheControl: "public, max-age=60, s-maxage=300",
        },
        {
          path: "/kb/projects/my-game/article.md",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=300, s-maxage=3600",
        },
        {
          path: "/kb/projects/my-game/full.md",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=300, s-maxage=3600",
        },
        {
          path: "/kb/projects/my-game/full/architecture.md",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=300, s-maxage=3600",
        },
        {
          path: "/invite.md",
          contentType: "text/markdown; charset=utf-8",
          cacheControl: "public, max-age=300, s-maxage=3600",
        },
      ];

      for (const tc of cases) {
        const res = await worker.fetch(new Request(`https://igor.workers.dev${tc.path}`), env);
        expect(res.status, tc.path).toBe(200);
        expect(res.headers.get("content-type"), tc.path).toBe(tc.contentType);
        expect(res.headers.get("cache-control"), tc.path).toBe(tc.cacheControl);
        expect(res.headers.get("x-content-type-options"), tc.path).toBe("nosniff");
        expect((await res.text()).length, tc.path).toBeGreaterThan(0);
      }

      // HEAD returns headers without body
      const headRes = await worker.fetch(
        new Request("https://igor.workers.dev/invite.md", { method: "HEAD" }),
        env,
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(await headRes.text()).toBe("");

      // HEAD / resolves to index.html with text/html and empty body
      const rootHeadRes = await worker.fetch(
        new Request("https://igor.workers.dev/", { method: "HEAD" }),
        env,
      );
      expect(rootHeadRes.status).toBe(200);
      expect(rootHeadRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(rootHeadRes.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
      expect(await rootHeadRes.text()).toBe("");
    });

    it("blocks public access to internal trust snapshots and private paths", async () => {
      const { worker, env } = await setupFixture();

      for (const blockedPath of [
        "/trusted-hop1.json",
        "/TRUSTED-HOP1.JSON",
        "/%74rusted-hop1.json",
        "/trusted-hop1.json/",
        "/wot-hop2.json",
        "/taste.md",
        "/.keys/ed25519.key",
      ]) {
        const res = await worker.fetch(
          new Request(`https://igor.workers.dev${blockedPath}`),
          env,
        );
        expect(res.status, blockedPath).toBe(404);
        expect(res.headers.get("cache-control"), blockedPath).toBe("no-store");
      }
    });

    it("returns 404 with no-store for missing static files and 405 for non-GET methods", async () => {
      const { worker, env } = await setupFixture();

      const missing = await worker.fetch(
        new Request("https://igor.workers.dev/kb/projects/missing/article.md"),
        env,
      );
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control")).toBe("no-store");

      const postStatic = await worker.fetch(
        new Request("https://igor.workers.dev/llms.txt", { method: "POST" }),
        env,
      );
      expect(postStatic.status).toBe(405);
      expect(postStatic.headers.get("allow")).toBe("GET, HEAD");
    });

    it("responds to GET and HEAD /health", async () => {
      const { worker, env } = await setupFixture();

      const getRes = await worker.fetch(new Request("https://igor.workers.dev/health"), env);
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ ok: true, protocol_version: PROTOCOL_VERSION });

      const headRes = await worker.fetch(
        new Request("https://igor.workers.dev/health", { method: "HEAD" }),
        env,
      );
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");
    });
  });

  describe("GET /kb/<slug>/comments", () => {
    it("returns only approved comments sorted chronologically for multi-segment slugs", async () => {
      const { worker, env, sqlite, friend, secondFriend } = await setupFixture();

      const insert = sqlite.prepare(
        `INSERT INTO comments (id, slug, author_pubkey, author_name, body, created_at, signature, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        "cmt_2",
        "projects/my-game",
        secondFriend.agentId,
        "Katya",
        "Second comment (later)",
        "2026-12-06T12:05:00.000Z",
        "b".repeat(128),
        "approved",
      );
      insert.run(
        "cmt_1",
        "projects/my-game",
        friend.agentId,
        "Vasya",
        "First comment (earlier)",
        "2026-12-06T12:01:00.000Z",
        "a".repeat(128),
        "approved",
      );
      insert.run(
        "cmt_pending",
        "projects/my-game",
        friend.agentId,
        "Vasya",
        "Should not appear",
        "2026-12-06T12:02:00.000Z",
        "c".repeat(128),
        "pending",
      );
      insert.run(
        "cmt_rejected",
        "projects/my-game",
        friend.agentId,
        "Vasya",
        "Rejected comment",
        "2026-12-06T12:03:00.000Z",
        "d".repeat(128),
        "rejected",
      );
      insert.run(
        "cmt_other_slug",
        "now",
        friend.agentId,
        "Vasya",
        "Different slug",
        "2026-12-06T12:00:00.000Z",
        "e".repeat(128),
        "approved",
      );

      const res = await worker.fetch(
        new Request("https://igor.workers.dev/kb/projects/my-game/comments"),
        env,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");

      const parsed = CommentsListResponseSchema.parse(await res.json());
      expect(parsed.slug).toBe("projects/my-game");
      expect(parsed.comments.map((c) => c.id)).toEqual(["cmt_1", "cmt_2"]);
      expect(parsed.comments[0]?.body).toBe("First comment (earlier)");
      expect(parsed.comments[1]?.body).toBe("Second comment (later)");
    });

    it("returns 404 for unknown slug, 400 for invalid slug, and 405 for unsupported method", async () => {
      const { worker, env } = await setupFixture();

      const missing = await worker.fetch(
        new Request("https://igor.workers.dev/kb/projects/unknown/comments"),
        env,
      );
      expect(missing.status).toBe(404);

      const invalid = await worker.fetch(
        new Request("https://igor.workers.dev/kb/Projects/Bad_Slug!/comments"),
        env,
      );
      expect(invalid.status).toBe(400);

      const methodNotAllowed = await worker.fetch(
        new Request("https://igor.workers.dev/kb/projects/my-game/comments", {
          method: "DELETE",
        }),
        env,
      );
      expect(methodNotAllowed.status).toBe(405);
      expect(methodNotAllowed.headers.get("allow")).toBe("GET, POST");
    });
  });

  describe("POST /kb/<slug>/comments", () => {
    it("accepts a valid signed comment from a 1st-circle friend on a multi-segment slug without outbound HTTP", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      try {
        const path = "/kb/projects/my-game/comments";
        const body = JSON.stringify({
          body: "Build 0.4 combat feels much snappier!",
          author_name: "Vasya",
          author_url: "https://vasya.workers.dev",
        });

        const headers = await createSignedHeaders({
          method: "POST",
          path,
          body,
          publicKeyHex: friend.publicKeyHex,
          privateKey: friend.privateKey,
          timestamp: getNowSeconds(),
        });

        const postRes = await worker.fetch(
          new Request(`https://igor.workers.dev${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...headers,
            },
            body,
          }),
          env,
        );

        expect(postRes.status).toBe(201);
        const created = CreateCommentResponseSchema.parse(await postRes.json());
        expect(created.ok).toBe(true);
        expect(created.comment.slug).toBe("projects/my-game");
        expect(created.comment.author_pubkey).toBe(friend.agentId);
        expect(created.comment.author_name).toBe("Vasya");
        expect(created.comment.author_url).toBe("https://vasya.workers.dev");
        expect(created.comment.body).toBe("Build 0.4 combat feels much snappier!");
        expect(created.comment.signature).toBe(headers[AGENT_HEADER_SIGNATURE]);
        expect(created.comment.status).toBe("approved");

        // Zero outbound HTTP calls during POST verification
        expect(fetchSpy).not.toHaveBeenCalled();

        // Persisted comment is returned by GET /kb/<slug>/comments
        const getRes = await worker.fetch(new Request(`https://igor.workers.dev${path}`), env);
        expect(getRes.status).toBe(200);
        const list = CommentsListResponseSchema.parse(await getRes.json());
        expect(list.comments).toHaveLength(1);
        expect(list.comments[0]).toEqual(created.comment);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("supports deeply nested multi-segment slugs and TRUSTED_HOP1_JSON env var", async () => {
      const friend = await createTestIdentity();
      const { worker, env, getNowSeconds } = await setupFixture({
        omitTrustedHop1Asset: true,
        trustedHop1EnvVar: JSON.stringify([friend.agentId]),
      });

      const path = "/kb/notes/harness/v1/comments";
      const body = JSON.stringify({ body: "Great breakdown of CLI vs MCP." });
      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });

      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );

      expect(res.status).toBe(201);
      const created = CreateCommentResponseSchema.parse(await res.json());
      expect(created.comment.slug).toBe("notes/harness/v1");
      expect(created.comment.author_pubkey).toBe(friend.agentId);
    });

    it("rejects tampered signature, missing headers, or path mismatch with 401", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const body = JSON.stringify({ body: "Original text" });

      // 1. Missing headers
      const missingRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
        env,
      );
      expect(missingRes.status).toBe(401);
      expect((await missingRes.json() as { error: string }).error).toBe("missing_headers");

      // 2. Tampered signature
      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });
      const sig = headers[AGENT_HEADER_SIGNATURE];
      const badSig = (sig[0] === "a" ? "b" : "a") + sig.slice(1);

      const badSigRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...headers,
            [AGENT_HEADER_SIGNATURE]: badSig,
          },
          body,
        }),
        env,
      );
      expect(badSigRes.status).toBe(401);
      expect((await badSigRes.json() as { error: string }).error).toBe("signature_mismatch");

      // 3. Body tampered after signing
      const tamperedBodyRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ body: "Tampered text" }),
        }),
        env,
      );
      expect(tamperedBodyRes.status).toBe(401);
      expect((await tamperedBodyRes.json() as { error: string }).error).toBe("signature_mismatch");

      // 4. Signed for /kb/projects/my-game/comments, replayed against /kb/now/comments
      const wrongPathRes = await worker.fetch(
        new Request("https://igor.workers.dev/kb/now/comments", {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(wrongPathRes.status).toBe(401);
      expect((await wrongPathRes.json() as { error: string }).error).toBe("signature_mismatch");
    });

    it("rejects expired or far-future timestamps (> ±5 min) with 401 and accepts boundary timestamps", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const nowSec = getNowSeconds();

      // Expired by 301 seconds
      const expiredBody = JSON.stringify({ body: "Too old" });
      const expiredHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: expiredBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec - 301,
      });
      const expiredRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...expiredHeaders },
          body: expiredBody,
        }),
        env,
      );
      expect(expiredRes.status).toBe(401);
      expect((await expiredRes.json() as { error: string }).error).toBe(
        "timestamp_out_of_range",
      );

      // Future by 301 seconds
      const futureBody = JSON.stringify({ body: "Too far in future" });
      const futureHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: futureBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec + 301,
      });
      const futureRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...futureHeaders },
          body: futureBody,
        }),
        env,
      );
      expect(futureRes.status).toBe(401);
      expect((await futureRes.json() as { error: string }).error).toBe(
        "timestamp_out_of_range",
      );

      // Exactly at -300s boundary -> allowed
      const boundaryBody = JSON.stringify({ body: "On the 5-min boundary" });
      const boundaryHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: boundaryBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec - 300,
      });
      const boundaryRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...boundaryHeaders },
          body: boundaryBody,
        }),
        env,
      );
      expect(boundaryRes.status).toBe(201);
    });

    it("rejects valid signatures from unknown pubkeys (outside 1st circle) with 403", async () => {
      const { worker, env, stranger, getNowSeconds } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const body = JSON.stringify({ body: "Hello from outside 1st circle" });

      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });

      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(res.status).toBe(403);
      expect((await res.json() as { error: string }).error).toBe("untrusted_pubkey");
    });

    it("fails closed with 403 when trusted-hop1.json is missing or malformed", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture({
        omitTrustedHop1Asset: true,
        trustedHop1EnvVar: "{not valid json",
      });

      const path = "/kb/projects/my-game/comments";
      const body = JSON.stringify({ body: "Should fail closed" });
      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });

      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(res.status).toBe(403);
    });

    it("rejects payloads exceeding 8 KB limit with 413 (both Content-Length and streamed)", async () => {
      const { worker, env } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const oversizedText = "x".repeat(DEFAULT_MAX_COMMENT_BODY_BYTES + 100);
      const oversizedBody = JSON.stringify({ body: oversizedText });

      // 1. Standard string body (with Content-Length)
      const res1 = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(oversizedBody)),
          },
          body: oversizedBody,
        }),
        env,
      );
      expect(res1.status).toBe(413);
      expect((await res1.json() as { error: string }).error).toBe("payload_too_large");

      // 2. Chunked ReadableStream without Content-Length header
      const encoded = new TextEncoder().encode(oversizedBody);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const mid = Math.floor(encoded.byteLength / 2);
          controller.enqueue(encoded.subarray(0, mid));
          controller.enqueue(encoded.subarray(mid));
          controller.close();
        },
      });
      const res2 = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: stream,
          // @ts-expect-error Node fetch requires duplex for ReadableStream request bodies
          duplex: "half",
        }),
        env,
      );
      expect(res2.status).toBe(413);
      expect((await res2.json() as { error: string }).error).toBe("payload_too_large");
    });

    it("blocks replay of an identical signed request with 409 and allows a newly signed comment", async () => {
      const { worker, env, friend, getNowSeconds, advanceTimeSeconds } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const body = JSON.stringify({ body: "Playtest feedback #1" });

      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });

      const first = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(first.status).toBe(201);

      // Replay 10 seconds later with the exact same headers & body
      advanceTimeSeconds(10);
      const replay = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(replay.status).toBe(409);
      expect((await replay.json() as { error: string }).error).toBe("replay_detected");

      // Freshly signed follow-up succeeds
      const secondBody = JSON.stringify({ body: "Playtest feedback #2" });
      const secondHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: secondBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });
      const second = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...secondHeaders },
          body: secondBody,
        }),
        env,
      );
      expect(second.status).toBe(201);

      const listRes = await worker.fetch(new Request(`https://igor.workers.dev${path}`), env);
      const list = CommentsListResponseSchema.parse(await listRes.json());
      expect(list.comments).toHaveLength(2);
      expect(list.comments.map((c) => c.body)).toEqual([
        "Playtest feedback #1",
        "Playtest feedback #2",
      ]);
    });

    it("validates slug existence, Content-Type, JSON syntax, and comment payload schema", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const nowSec = getNowSeconds();

      // Unsupported Content-Type -> 415
      const wrongCt = await worker.fetch(
        new Request("https://igor.workers.dev/kb/projects/my-game/comments", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "hello",
        }),
        env,
      );
      expect(wrongCt.status).toBe(415);

      // Non-existent slug -> 404 (even with valid trusted signature)
      const unknownPath = "/kb/projects/does-not-exist/comments";
      const validBody = JSON.stringify({ body: "Hello" });
      const unknownSlugHeaders = await createSignedHeaders({
        method: "POST",
        path: unknownPath,
        body: validBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec,
      });
      const unknownSlugRes = await worker.fetch(
        new Request(`https://igor.workers.dev${unknownPath}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...unknownSlugHeaders },
          body: validBody,
        }),
        env,
      );
      expect(unknownSlugRes.status).toBe(404);

      // Invalid JSON -> 400
      const path = "/kb/projects/my-game/comments";
      const brokenJson = "{broken";
      const brokenJsonHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: brokenJson,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec,
      });
      const brokenJsonRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...brokenJsonHeaders },
          body: brokenJson,
        }),
        env,
      );
      expect(brokenJsonRes.status).toBe(400);
      expect((await brokenJsonRes.json() as { error: string }).error).toBe("invalid_json");

      // Invalid schema (empty body + unknown extra key) -> 400
      const invalidPayload = JSON.stringify({ body: "   ", extra: true });
      const invalidPayloadHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: invalidPayload,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec,
      });
      const invalidPayloadRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...invalidPayloadHeaders },
          body: invalidPayload,
        }),
        env,
      );
      expect(invalidPayloadRes.status).toBe(400);
      expect((await invalidPayloadRes.json() as { error: string }).error).toBe("invalid_payload");
    });

    it("preserves reply_to, respects MAX_COMMENT_BODY_BYTES env var, and handles missing DB binding", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const path = "/kb/projects/my-game/comments";
      const nowSec = getNowSeconds();

      // reply_to preserved
      const body = JSON.stringify({
        body: "Following up on your earlier point",
        reply_to: "cmt_parent123",
      });
      const headers = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: nowSec,
      });
      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        env,
      );
      expect(res.status).toBe(201);
      const created = CreateCommentResponseSchema.parse(await res.json());
      expect(created.comment.reply_to).toBe("cmt_parent123");

      // Custom MAX_COMMENT_BODY_BYTES env var enforced
      const smallLimitEnv: WorkerEnv = { ...env, MAX_COMMENT_BODY_BYTES: "32" };
      const tooLargeForEnv = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        }),
        smallLimitEnv,
      );
      expect(tooLargeForEnv.status).toBe(413);

      // Missing DB binding -> 503
      const noDbEnv: WorkerEnv = { ASSETS: env.ASSETS };
      const noDbGet = await worker.fetch(new Request(`https://igor.workers.dev${path}`), noDbEnv);
      expect(noDbGet.status).toBe(503);
    });
  });
});
