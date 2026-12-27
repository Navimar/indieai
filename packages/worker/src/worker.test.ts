import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_HEADER_CHALLENGE_ID,
  AGENT_HEADER_CHALLENGE_NONCE,
  AGENT_HEADER_SIGNATURE,
  ChallengeResponseSchema,
  CommentsListResponseSchema,
  CreateCommentResponseSchema,
  CreateMentionResponseSchema,
  HASHCASH_ALGORITHM,
  MentionsListResponseSchema,
  OwnerCommentsListResponseSchema,
  createSignedHeaders,
  formatAgentId,
  generateSerializedEd25519KeyPair,
  generateSerializedX25519KeyPair,
  PROTOCOL_VERSION,
  solveHashcash,
  verifyHashcash,
  type AgentPassport,
  type IndexDocument,
  type StrangerPolicy,
  type TrustedHop1Document,
} from "@agentroll/protocol";
import {
  createWorker,
  DEFAULT_CHALLENGE_DIFFICULTY,
  DEFAULT_MAX_COMMENT_BODY_BYTES,
  DEFAULT_STRANGER_MENTIONS_PER_24H,
  type AssetsFetcher,
  type D1Database,
  type D1PreparedStatement,
  type D1Result,
  type WorkerEnv,
} from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_0001_SQL = readFileSync(
  resolve(__dirname, "../migrations/0001_init.sql"),
  "utf8",
);
const MIGRATION_0002_SQL = readFileSync(
  resolve(__dirname, "../migrations/0002_challenges_mentions.sql"),
  "utf8",
);

/**
 * In-memory Cloudflare D1 adapter backed by Node's built-in `node:sqlite`.
 * Executes the real SQL migrations (`0001_init.sql`, `0002_challenges_mentions.sql`) and queries.
 */
function createSqliteD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(MIGRATION_0001_SQL);
  sqlite.exec(MIGRATION_0002_SQL);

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
  strangerPolicy?: StrangerPolicy;
  challengeDifficulty?: number;
  challengeDifficultyEnvVar?: string;
  omitAgentPassportAsset?: boolean;
}) {
  const owner = await createTestIdentity();
  const ownerX25519 = await generateSerializedX25519KeyPair();
  const friend = await createTestIdentity();
  const secondFriend = await createTestIdentity();
  const stranger = await createTestIdentity();

  const passport: AgentPassport = {
    protocol_version: PROTOCOL_VERSION,
    id: owner.agentId,
    name: "Igor",
    handle: "igor",
    base_url: "https://igor.workers.dev",
    moved_to: null,
    keys: {
      signing_ed25519: owner.publicKeyHex,
      encryption_x25519: ownerX25519.publicKey,
    },
    endpoints: {
      llms_txt: "/llms.txt",
      llms_full_txt: "/llms-full.txt",
      index: "/index.json",
      changes: "/changes.json",
      links: "/links.json",
      comments: "/kb/<slug>/comments",
      inbox: "/inbox",
      mentions: "/mentions",
      challenge: "/challenge",
    },
    anti_spam: {
      trusted_hops: 2,
      stranger_policy: options?.strangerPolicy ?? "captcha",
      supported_challenges: [HASHCASH_ALGORITHM],
    },
    offers: [],
    asks: [],
    updated_at: "2026-12-05T08:00:00Z",
  };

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
    ...(options?.omitAgentPassportAsset
      ? {}
      : { "/.well-known/agent.json": JSON.stringify(passport) }),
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
    ...(options?.challengeDifficultyEnvVar !== undefined
      ? { CHALLENGE_DIFFICULTY: options.challengeDifficultyEnvVar }
      : {}),
  };

  const worker = createWorker({
    now: () => currentTimeMs,
    maxBodyBytes: options?.maxBodyBytes,
    challengeDifficulty: options?.challengeDifficulty,
  });

  return {
    worker,
    env,
    sqlite,
    owner,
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

  describe("GET /challenge (Hashcash)", () => {
    it("issues a hashcash-sha256-v1 challenge with default difficulty 18 and 10-min TTL, and cleans up expired rows", async () => {
      const { worker, env, sqlite, getNowSeconds, advanceTimeSeconds } = await setupFixture();

      const res1 = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
      expect(res1.status).toBe(200);
      expect(res1.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(res1.headers.get("cache-control")).toBe("no-store");

      const ch1 = ChallengeResponseSchema.parse(await res1.json());
      expect(ch1.algorithm).toBe(HASHCASH_ALGORITHM);
      expect(ch1.difficulty).toBe(DEFAULT_CHALLENGE_DIFFICULTY);
      expect(ch1.prefix).toMatch(/^[0-9a-f]{32}$/);
      expect(Date.parse(ch1.expires_at)).toBe((getNowSeconds() + 600) * 1000);

      // Advance past TTL and request another challenge -> expired row is cleaned up
      advanceTimeSeconds(601);
      const res2 = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
      expect(res2.status).toBe(200);
      const ch2 = ChallengeResponseSchema.parse(await res2.json());
      expect(ch2.challenge_id).not.toBe(ch1.challenge_id);
      expect(ch2.prefix).not.toBe(ch1.prefix);

      const rows = sqlite.prepare("SELECT id FROM challenges").all() as Array<{ id: string }>;
      expect(rows.map((r) => r.id)).toEqual([ch2.challenge_id]);
    });

    it("respects CHALLENGE_DIFFICULTY env var, rejects non-GET with 405, and returns 503 without DB", async () => {
      const { worker, env } = await setupFixture({ challengeDifficultyEnvVar: "10" });

      const res = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
      expect(res.status).toBe(200);
      const ch = ChallengeResponseSchema.parse(await res.json());
      expect(ch.difficulty).toBe(10);

      const postRes = await worker.fetch(
        new Request("https://igor.workers.dev/challenge", { method: "POST" }),
        env,
      );
      expect(postRes.status).toBe(405);
      expect(postRes.headers.get("allow")).toBe("GET");

      const noDbRes = await worker.fetch(
        new Request("https://igor.workers.dev/challenge"),
        { ASSETS: env.ASSETS },
      );
      expect(noDbRes.status).toBe(503);
    });
  });

  describe("POST /mentions", () => {
    it("allows a 1st-circle friend without Hashcash challenge and without outbound HTTP", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      try {
        const path = "/mentions";
        const body = JSON.stringify({
          source_url: "https://vasya.workers.dev/kb/notes/harness/article.md",
          target_url: "https://igor.workers.dev/kb/projects/my-game/article.md",
          note: "Linked your combat design notes!",
        });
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
        const created = CreateMentionResponseSchema.parse(await res.json());
        expect(created.ok).toBe(true);
        expect(created.mention.source_pubkey).toBe(friend.agentId);
        expect(created.mention.kind).toBe("mention");
        expect(created.mention.note).toBe("Linked your combat design notes!");
        expect(created.mention.status).toBe("unread");
        expect(created.mention.signature).toBe(headers[AGENT_HEADER_SIGNATURE]);

        // Zero outbound HTTP calls during POST /mentions
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("requires a valid one-time Hashcash challenge for strangers, rejects reuse/expiry/invalid PoW", async () => {
      const { worker, env, stranger, getNowSeconds, advanceTimeSeconds } = await setupFixture({
        challengeDifficultyEnvVar: "8",
      });
      const path = "/mentions";

      // 1. Stranger without challenge headers -> 402 challenge_required
      const body1 = JSON.stringify({
        source_url: "https://stranger.example/kb/hello/article.md",
        target_url: "https://igor.workers.dev/kb/projects/my-game/article.md",
        kind: "hello",
        note: "Hi from outside 1st circle!",
      });
      const sig1 = await createSignedHeaders({
        method: "POST",
        path,
        body: body1,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const missingChallengeRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...sig1 },
          body: body1,
        }),
        env,
      );
      expect(missingChallengeRes.status).toBe(402);
      const missingChallengeJson = (await missingChallengeRes.json()) as {
        error: string;
        challenge_endpoint: string;
      };
      expect(missingChallengeJson.error).toBe("challenge_required");
      expect(missingChallengeJson.challenge_endpoint).toBe("/challenge");

      // 2. Request a challenge from GET /challenge
      const chRes = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
      expect(chRes.status).toBe(200);
      const challenge = ChallengeResponseSchema.parse(await chRes.json());

      // 3. Invalid solution -> 402 challenge_required (and does not consume challenge)
      let badNonce = "definitely-wrong-nonce-0";
      for (let i = 0; i < 100; i += 1) {
        const candidate = `definitely-wrong-nonce-${i}`;
        if (!(await verifyHashcash(challenge.prefix, candidate, challenge.difficulty))) {
          badNonce = candidate;
          break;
        }
      }
      const badNonceRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...sig1,
            [AGENT_HEADER_CHALLENGE_ID]: challenge.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: badNonce,
          },
          body: body1,
        }),
        env,
      );
      expect(badNonceRes.status).toBe(402);
      expect((await badNonceRes.json() as { error: string }).error).toBe("challenge_required");

      // 4. Solve challenge legitimately -> 201 Created
      const solvedNonce = await solveHashcash(challenge.prefix, challenge.difficulty);
      const okRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...sig1,
            [AGENT_HEADER_CHALLENGE_ID]: challenge.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: solvedNonce,
          },
          body: body1,
        }),
        env,
      );
      expect(okRes.status).toBe(201);
      const created = CreateMentionResponseSchema.parse(await okRes.json());
      expect(created.mention.source_pubkey).toBe(stranger.agentId);
      expect(created.mention.kind).toBe("hello");

      // 5. Reusing the exact same challenge with a NEWLY signed request -> 402 challenge_required
      advanceTimeSeconds(5);
      const body2 = JSON.stringify({
        source_url: "https://stranger.example/kb/post-2/article.md",
        target_url: "https://igor.workers.dev/kb/now/article.md",
        kind: "mention",
      });
      const sig2 = await createSignedHeaders({
        method: "POST",
        path,
        body: body2,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const reusedRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...sig2,
            [AGENT_HEADER_CHALLENGE_ID]: challenge.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: solvedNonce,
          },
          body: body2,
        }),
        env,
      );
      expect(reusedRes.status).toBe(402);
      const reusedJson = (await reusedRes.json()) as { error: string; challenge_endpoint: string };
      expect(reusedJson.error).toBe("challenge_required");
      expect(reusedJson.challenge_endpoint).toBe("/challenge");

      // 6. Expired challenge (>10 min) -> 402 challenge_required
      const expiringChRes = await worker.fetch(
        new Request("https://igor.workers.dev/challenge"),
        env,
      );
      const expiringCh = ChallengeResponseSchema.parse(await expiringChRes.json());
      const expiringNonce = await solveHashcash(expiringCh.prefix, expiringCh.difficulty);

      advanceTimeSeconds(601);
      const sig3 = await createSignedHeaders({
        method: "POST",
        path,
        body: body2,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const expiredChRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...sig3,
            [AGENT_HEADER_CHALLENGE_ID]: expiringCh.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: expiringNonce,
          },
          body: body2,
        }),
        env,
      );
      expect(expiredChRes.status).toBe(402);
      expect((await expiredChRes.json() as { error: string }).error).toBe("challenge_required");
    });

    it("enforces stranger rate limit (5 mentions per 24h -> 429) and resets after 24h", async () => {
      const { worker, env, stranger, getNowSeconds, advanceTimeSeconds } = await setupFixture({
        challengeDifficultyEnvVar: "4",
      });
      const path = "/mentions";

      async function sendStrangerMention(idx: number) {
        const chRes = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
        const ch = ChallengeResponseSchema.parse(await chRes.json());
        const nonce = await solveHashcash(ch.prefix, ch.difficulty);
        const body = JSON.stringify({
          source_url: `https://stranger.example/posts/${idx}`,
          target_url: "https://igor.workers.dev/kb/projects/my-game/article.md",
          kind: "mention",
        });
        const headers = await createSignedHeaders({
          method: "POST",
          path,
          body,
          publicKeyHex: stranger.publicKeyHex,
          privateKey: stranger.privateKey,
          timestamp: getNowSeconds(),
        });
        return worker.fetch(
          new Request(`https://igor.workers.dev${path}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...headers,
              [AGENT_HEADER_CHALLENGE_ID]: ch.challenge_id,
              [AGENT_HEADER_CHALLENGE_NONCE]: nonce,
            },
            body,
          }),
          env,
        );
      }

      for (let i = 1; i <= DEFAULT_STRANGER_MENTIONS_PER_24H; i += 1) {
        const res = await sendStrangerMention(i);
        expect(res.status, `mention #${i}`).toBe(201);
        advanceTimeSeconds(60);
      }

      // 6th mention within 24 hours -> 429 rate_limit_exceeded
      const sixthRes = await sendStrangerMention(6);
      expect(sixthRes.status).toBe(429);
      expect((await sixthRes.json() as { error: string }).error).toBe("rate_limit_exceeded");

      // Advance >24 hours -> allowed again
      advanceTimeSeconds(24 * 60 * 60 + 1);
      const afterWindowRes = await sendStrangerMention(7);
      expect(afterWindowRes.status).toBe(201);
    });

    it("enforces anti_spam.stranger_policy='reject' with 403 while still allowing 1st-circle friends", async () => {
      const { worker, env, friend, stranger, getNowSeconds } = await setupFixture({
        strangerPolicy: "reject",
      });
      const path = "/mentions";
      const body = JSON.stringify({
        source_url: "https://node.example/kb/post/article.md",
        target_url: "https://igor.workers.dev/kb/now/article.md",
        kind: "follow",
      });

      const strangerHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const strangerRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...strangerHeaders },
          body,
        }),
        env,
      );
      expect(strangerRes.status).toBe(403);
      expect((await strangerRes.json() as { error: string }).error).toBe("stranger_rejected");

      const friendHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });
      const friendRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...friendHeaders },
          body,
        }),
        env,
      );
      expect(friendRes.status).toBe(201);
    });

    it("allows strangers without Hashcash when anti_spam.stranger_policy='allow'", async () => {
      const { worker, env, stranger, getNowSeconds } = await setupFixture({
        strangerPolicy: "allow",
      });
      const path = "/mentions";
      const body = JSON.stringify({
        source_url: "https://stranger.example/kb/post/article.md",
        target_url: "https://igor.workers.dev/kb/now/article.md",
        kind: "hello",
      });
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
      expect(res.status).toBe(201);
      const created = CreateMentionResponseSchema.parse(await res.json());
      expect(created.mention.source_pubkey).toBe(stranger.agentId);
    });

    it("blocks replay of identical signed POST /mentions with 409 (both friend and stranger)", async () => {
      const { worker, env, friend, stranger, getNowSeconds, advanceTimeSeconds } =
        await setupFixture({ challengeDifficultyEnvVar: "4" });
      const path = "/mentions";

      // 1. Friend replay
      const friendBody = JSON.stringify({
        source_url: "https://vasya.workers.dev",
        target_url: "https://igor.workers.dev",
        kind: "follow",
      });
      const friendHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: friendBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });

      const f1 = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...friendHeaders },
          body: friendBody,
        }),
        env,
      );
      expect(f1.status).toBe(201);

      advanceTimeSeconds(10);
      const fReplay = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...friendHeaders },
          body: friendBody,
        }),
        env,
      );
      expect(fReplay.status).toBe(409);
      expect((await fReplay.json() as { error: string }).error).toBe("replay_detected");

      // 2. Stranger replay (same signature + same challenge) -> 409 replay_detected
      const chRes = await worker.fetch(new Request("https://igor.workers.dev/challenge"), env);
      const ch = ChallengeResponseSchema.parse(await chRes.json());
      const nonce = await solveHashcash(ch.prefix, ch.difficulty);

      const strangerBody = JSON.stringify({
        source_url: "https://stranger.example",
        target_url: "https://igor.workers.dev",
        kind: "hello",
      });
      const strangerHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: strangerBody,
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const s1 = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...strangerHeaders,
            [AGENT_HEADER_CHALLENGE_ID]: ch.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: nonce,
          },
          body: strangerBody,
        }),
        env,
      );
      expect(s1.status).toBe(201);

      advanceTimeSeconds(10);
      const sReplay = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...strangerHeaders,
            [AGENT_HEADER_CHALLENGE_ID]: ch.challenge_id,
            [AGENT_HEADER_CHALLENGE_NONCE]: nonce,
          },
          body: strangerBody,
        }),
        env,
      );
      expect(sReplay.status).toBe(409);
      expect((await sReplay.json() as { error: string }).error).toBe("replay_detected");
    });

    it("enforces body size limit (413), signature (401), Content-Type (415), and schema validation (400)", async () => {
      const { worker, env, friend, getNowSeconds } = await setupFixture();
      const path = "/mentions";

      // 415 Unsupported Media Type
      const badCt = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "hello",
        }),
        env,
      );
      expect(badCt.status).toBe(415);

      // 413 Payload Too Large
      const oversized = JSON.stringify({
        source_url: "https://vasya.workers.dev",
        target_url: "https://igor.workers.dev",
        note: "a".repeat(DEFAULT_MAX_COMMENT_BODY_BYTES + 100),
      });
      const tooLarge = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: oversized,
        }),
        env,
      );
      expect(tooLarge.status).toBe(413);

      // 401 Missing signature
      const unsigned = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            source_url: "https://vasya.workers.dev",
            target_url: "https://igor.workers.dev",
          }),
        }),
        env,
      );
      expect(unsigned.status).toBe(401);

      // 400 Invalid payload (note > 280 chars)
      const invalidBody = JSON.stringify({
        source_url: "https://vasya.workers.dev",
        target_url: "https://igor.workers.dev",
        note: "x".repeat(281),
      });
      const invalidHeaders = await createSignedHeaders({
        method: "POST",
        path,
        body: invalidBody,
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });
      const invalidRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...invalidHeaders },
          body: invalidBody,
        }),
        env,
      );
      expect(invalidRes.status).toBe(400);
      expect((await invalidRes.json() as { error: string }).error).toBe("invalid_payload");
    });
  });

  describe("GET /mentions (owner-only)", () => {
    it("allows only the node owner with a valid Ed25519 signature and rejects unsigned, friend, and stranger requests", async () => {
      const { worker, env, owner, friend, stranger, getNowSeconds } = await setupFixture();
      const path = "/mentions";

      // 1. Unsigned -> 401
      const unsignedRes = await worker.fetch(new Request(`https://igor.workers.dev${path}`), env);
      expect(unsignedRes.status).toBe(401);

      // 2. Signed by 1st-circle friend -> 403
      const friendHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: friend.publicKeyHex,
        privateKey: friend.privateKey,
        timestamp: getNowSeconds(),
      });
      const friendRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: friendHeaders }),
        env,
      );
      expect(friendRes.status).toBe(403);
      expect((await friendRes.json() as { error: string }).error).toBe("forbidden");

      // 3. Signed by stranger -> 403
      const strangerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: stranger.publicKeyHex,
        privateKey: stranger.privateKey,
        timestamp: getNowSeconds(),
      });
      const strangerRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: strangerHeaders }),
        env,
      );
      expect(strangerRes.status).toBe(403);

      // 4. Signed by owner -> 200
      const ownerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: owner.publicKeyHex,
        privateKey: owner.privateKey,
        timestamp: getNowSeconds(),
      });
      const ownerRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
        env,
      );
      expect(ownerRes.status).toBe(200);
      const list = MentionsListResponseSchema.parse(await ownerRes.json());
      expect(list.mentions).toEqual([]);

      // 5. Unsupported method -> 405
      const deleteRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "DELETE" }),
        env,
      );
      expect(deleteRes.status).toBe(405);
      expect(deleteRes.headers.get("allow")).toBe("GET, POST");
    });

    it("fails closed with 403 when /.well-known/agent.json is missing", async () => {
      const { worker, env, owner, getNowSeconds } = await setupFixture({
        omitAgentPassportAsset: true,
      });
      const path = "/mentions";
      const ownerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: owner.publicKeyHex,
        privateKey: owner.privateKey,
        timestamp: getNowSeconds(),
      });
      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
        env,
      );
      expect(res.status).toBe(403);
    });

    it("returns mentions sorted newest-first and supports ?limit= and ?since= filters", async () => {
      const { worker, env, owner, friend, getNowSeconds, advanceTimeSeconds } =
        await setupFixture();
      const path = "/mentions";

      const createdIds: string[] = [];
      const createdTimestamps: string[] = [];

      for (const [idx, kind] of (["follow", "mention", "reply"] as const).entries()) {
        const body = JSON.stringify({
          source_url: `https://vasya.workers.dev/entry-${idx + 1}`,
          target_url: "https://igor.workers.dev/kb/projects/my-game/article.md",
          kind,
          note: `Mention #${idx + 1}`,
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
            headers: { "content-type": "application/json", ...headers },
            body,
          }),
          env,
        );
        expect(postRes.status).toBe(201);
        const parsed = CreateMentionResponseSchema.parse(await postRes.json());
        createdIds.push(parsed.mention.id);
        createdTimestamps.push(parsed.mention.created_at);
        advanceTimeSeconds(60);
      }

      const ownerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: owner.publicKeyHex,
        privateKey: owner.privateKey,
        timestamp: getNowSeconds(),
      });

      // Default list -> newest first
      const allRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
        env,
      );
      expect(allRes.status).toBe(200);
      const all = MentionsListResponseSchema.parse(await allRes.json());
      expect(all.mentions.map((m) => m.id)).toEqual([
        createdIds[2],
        createdIds[1],
        createdIds[0],
      ]);

      // ?limit=2
      const limitedRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=2`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(limitedRes.status).toBe(200);
      const limited = MentionsListResponseSchema.parse(await limitedRes.json());
      expect(limited.mentions.map((m) => m.id)).toEqual([createdIds[2], createdIds[1]]);

      // ?limit=500 clamped to max 200 (still succeeds)
      const clampedRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=500`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(clampedRes.status).toBe(200);

      // ?since=<first mention timestamp> -> returns mentions #3 and #2 newest-first
      const sinceRes = await worker.fetch(
        new Request(
          `https://igor.workers.dev${path}?since=${encodeURIComponent(createdTimestamps[0]!)}`,
          { method: "GET", headers: ownerHeaders },
        ),
        env,
      );
      expect(sinceRes.status).toBe(200);
      const sinceList = MentionsListResponseSchema.parse(await sinceRes.json());
      expect(sinceList.mentions.map((m) => m.id)).toEqual([createdIds[2], createdIds[1]]);

      // Invalid query params -> 400
      const badLimitRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=0`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(badLimitRes.status).toBe(400);

      const badSinceRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?since=not-a-timestamp`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(badSinceRes.status).toBe(400);
    });
  });

  describe("GET /comments (owner-only)", () => {
    it("allows only the node owner with a valid Ed25519 signature and rejects unsigned, friend, and stranger requests without outbound HTTP", async () => {
      const { worker, env, owner, friend, stranger, getNowSeconds } = await setupFixture();
      const path = "/comments";
      const fetchSpy = vi.spyOn(globalThis, "fetch");

      try {
        // 1. Unsigned -> 401
        const unsignedRes = await worker.fetch(new Request(`https://igor.workers.dev${path}`), env);
        expect(unsignedRes.status).toBe(401);

        // 2. Signed by 1st-circle friend -> 403
        const friendHeaders = await createSignedHeaders({
          method: "GET",
          path,
          body: "",
          publicKeyHex: friend.publicKeyHex,
          privateKey: friend.privateKey,
          timestamp: getNowSeconds(),
        });
        const friendRes = await worker.fetch(
          new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: friendHeaders }),
          env,
        );
        expect(friendRes.status).toBe(403);
        expect((await friendRes.json() as { error: string }).error).toBe("forbidden");

        // 3. Signed by stranger -> 403
        const strangerHeaders = await createSignedHeaders({
          method: "GET",
          path,
          body: "",
          publicKeyHex: stranger.publicKeyHex,
          privateKey: stranger.privateKey,
          timestamp: getNowSeconds(),
        });
        const strangerRes = await worker.fetch(
          new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: strangerHeaders }),
          env,
        );
        expect(strangerRes.status).toBe(403);

        // 4. Signed by owner -> 200
        const ownerHeaders = await createSignedHeaders({
          method: "GET",
          path,
          body: "",
          publicKeyHex: owner.publicKeyHex,
          privateKey: owner.privateKey,
          timestamp: getNowSeconds(),
        });
        const ownerRes = await worker.fetch(
          new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
          env,
        );
        expect(ownerRes.status).toBe(200);
        const list = OwnerCommentsListResponseSchema.parse(await ownerRes.json());
        expect(list.comments).toEqual([]);
        expect(list.total).toBe(0);
        expect(list.since).toBeUndefined();

        // 5. Unsupported method -> 405
        const postRes = await worker.fetch(
          new Request(`https://igor.workers.dev${path}`, { method: "POST" }),
          env,
        );
        expect(postRes.status).toBe(405);
        expect(postRes.headers.get("allow")).toBe("GET");

        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        fetchSpy.mockRestore();
      }
    });

    it("fails closed with 403 when /.well-known/agent.json is missing", async () => {
      const { worker, env, owner, getNowSeconds } = await setupFixture({
        omitAgentPassportAsset: true,
      });
      const path = "/comments";
      const ownerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: owner.publicKeyHex,
        privateKey: owner.privateKey,
        timestamp: getNowSeconds(),
      });
      const res = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
        env,
      );
      expect(res.status).toBe(403);
    });

    it("returns comments across all slugs sorted newest-first and supports ?limit= and ?since= filters", async () => {
      const { worker, env, owner, friend, secondFriend, getNowSeconds, advanceTimeSeconds } =
        await setupFixture();

      const slugs = ["now", "projects/my-game", "notes/harness/v1"] as const;
      const createdIds: string[] = [];
      const createdTimestamps: string[] = [];

      for (const [idx, slug] of slugs.entries()) {
        const sender = idx % 2 === 0 ? friend : secondFriend;
        const postPath = `/kb/${slug}/comments`;
        const body = JSON.stringify({
          body: `Comment #${idx + 1} on ${slug}`,
          author_name: idx % 2 === 0 ? "Vasya" : "Katya",
          author_url: idx % 2 === 0 ? "https://vasya.workers.dev" : "https://katya.workers.dev",
        });
        const headers = await createSignedHeaders({
          method: "POST",
          path: postPath,
          body,
          publicKeyHex: sender.publicKeyHex,
          privateKey: sender.privateKey,
          timestamp: getNowSeconds(),
        });
        const postRes = await worker.fetch(
          new Request(`https://igor.workers.dev${postPath}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body,
          }),
          env,
        );
        expect(postRes.status).toBe(201);
        const parsed = CreateCommentResponseSchema.parse(await postRes.json());
        createdIds.push(parsed.comment.id);
        createdTimestamps.push(parsed.comment.created_at);
        advanceTimeSeconds(60);
      }

      const path = "/comments";
      const ownerHeaders = await createSignedHeaders({
        method: "GET",
        path,
        body: "",
        publicKeyHex: owner.publicKeyHex,
        privateKey: owner.privateKey,
        timestamp: getNowSeconds(),
      });

      // Default list -> all slugs, newest first
      const allRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}`, { method: "GET", headers: ownerHeaders }),
        env,
      );
      expect(allRes.status).toBe(200);
      const all = OwnerCommentsListResponseSchema.parse(await allRes.json());
      expect(all.comments.map((c) => c.id)).toEqual([
        createdIds[2],
        createdIds[1],
        createdIds[0],
      ]);
      expect(all.comments.map((c) => c.slug)).toEqual([
        "notes/harness/v1",
        "projects/my-game",
        "now",
      ]);
      expect(all.total).toBe(3);

      // ?limit=2
      const limitedRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=2`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(limitedRes.status).toBe(200);
      const limited = OwnerCommentsListResponseSchema.parse(await limitedRes.json());
      expect(limited.comments.map((c) => c.id)).toEqual([createdIds[2], createdIds[1]]);
      expect(limited.total).toBe(2);

      // ?limit=500 clamped to max 200 (still succeeds)
      const clampedRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=500`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(clampedRes.status).toBe(200);

      // ?since=<first comment timestamp> -> returns comments #3 and #2 newest-first
      const sinceRes = await worker.fetch(
        new Request(
          `https://igor.workers.dev${path}?since=${encodeURIComponent(createdTimestamps[0]!)}`,
          { method: "GET", headers: ownerHeaders },
        ),
        env,
      );
      expect(sinceRes.status).toBe(200);
      const sinceList = OwnerCommentsListResponseSchema.parse(await sinceRes.json());
      expect(sinceList.comments.map((c) => c.id)).toEqual([createdIds[2], createdIds[1]]);
      expect(sinceList.since).toBe(createdTimestamps[0]);

      // Invalid query params -> 400
      const badLimitRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?limit=0`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(badLimitRes.status).toBe(400);

      const badSinceRes = await worker.fetch(
        new Request(`https://igor.workers.dev${path}?since=not-a-timestamp`, {
          method: "GET",
          headers: ownerHeaders,
        }),
        env,
      );
      expect(badSinceRes.status).toBe(400);
    });
  });
});
