import { describe, expect, it } from "vitest";
import {
  AgentConfigSchema,
  AgentPassportSchema,
  ArtifactKindSchema,
  ChallengeResponseSchema,
  ChangesSchema,
  CommentSchema,
  CommentsListResponseSchema,
  CreateCommentRequestSchema,
  CreateCommentResponseSchema,
  CreateMentionRequestSchema,
  CreateMentionResponseSchema,
  HASHCASH_ALGORITHM,
  IndexSchema,
  KbEntryTypeSchema,
  KbMetaSchema,
  LinksSchema,
  MentionKindSchema,
  MentionSchema,
  MentionsListResponseSchema,
  OwnerCommentsListResponseSchema,
  PROTOCOL_VERSION,
  TrustedHop1Schema,
  parseChangelogJsonl,
  serializeChangelogEntry,
} from "./index.js";

const ED25519_HEX = "7f9c2a0102030405060708090a0b0c0d0e0f101112131415161718191a1be41b";
const X25519_HEX = "3b18d00102030405060708090a0b0c0d0e0f101112131415161718191a1b99a2";
const OTHER_ED25519_HEX = "91aa040102030405060708090a0b0c0d0e0f101112131415161718191a1bc812";
const SIG_HEX = "a".repeat(128);

describe("AgentConfigSchema & AgentPassportSchema", () => {
  it("parses a minimal agent.config.json and applies defaults", () => {
    const parsed = AgentConfigSchema.parse({
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
    });

    expect(parsed.protocol_version).toBe(PROTOCOL_VERSION);
    expect(parsed.moved_to).toBeNull();
    expect(parsed.offers).toEqual([]);
    expect(parsed.asks).toEqual([]);
  });

  it("validates a full /.well-known/agent.json passport from SPEC", () => {
    const passport = AgentPassportSchema.parse({
      protocol_version: "0.1.0",
      id: `ed25519:${ED25519_HEX}`,
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      moved_to: null,
      keys: {
        signing_ed25519: ED25519_HEX,
        encryption_x25519: X25519_HEX,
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
        stranger_policy: "captcha",
        supported_challenges: ["hashcash-sha256-v1"],
      },
      offers: ["Настройка локальных агентских харнессов"],
      asks: ["Плейтестеры на билд 0.4 инди-игры"],
      updated_at: "2026-12-05T08:00:00Z",
    });

    expect(passport.id).toBe(`ed25519:${ED25519_HEX}`);
    expect(passport.anti_spam.trusted_hops).toBe(2);
  });

  it("accepts a signed moved_to migration record", () => {
    const result = AgentPassportSchema.safeParse({
      protocol_version: "0.1.0",
      id: `ed25519:${ED25519_HEX}`,
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      moved_to: {
        url: "https://igor.example.com",
        moved_at: "2026-12-06T10:00:00Z",
        signature: SIG_HEX,
      },
      keys: {
        signing_ed25519: ED25519_HEX,
        encryption_x25519: X25519_HEX,
      },
      endpoints: {},
      anti_spam: {},
      offers: [],
      asks: [],
      updated_at: "2026-12-06T10:00:00Z",
    });

    expect(result.success).toBe(true);
  });

  it("rejects passport when id does not match keys.signing_ed25519", () => {
    const result = AgentPassportSchema.safeParse({
      protocol_version: "0.1.0",
      id: `ed25519:${OTHER_ED25519_HEX}`,
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      moved_to: null,
      keys: {
        signing_ed25519: ED25519_HEX,
        encryption_x25519: X25519_HEX,
      },
      endpoints: {},
      anti_spam: {},
      offers: [],
      asks: [],
      updated_at: "2026-12-05T08:00:00Z",
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["id"]);
    }
  });

  it("rejects uppercase or malformed keys and wrong protocol_version", () => {
    const badKey = AgentPassportSchema.safeParse({
      protocol_version: "0.1.0",
      id: `ed25519:${ED25519_HEX.toUpperCase()}`,
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      moved_to: null,
      keys: {
        signing_ed25519: ED25519_HEX.toUpperCase(),
        encryption_x25519: "not-a-hex-key",
      },
      endpoints: {},
      anti_spam: {},
      offers: [],
      asks: [],
      updated_at: "2026-12-05T08:00:00Z",
    });
    expect(badKey.success).toBe(false);

    const badVersion = AgentConfigSchema.safeParse({
      protocol_version: "0.2.0",
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
    });
    expect(badVersion.success).toBe(false);
  });

  it("accepts optional dlp allowlist in agent.config.json", () => {
    const parsed = AgentConfigSchema.parse({
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      dlp: {
        allowlist: [
          "192.168.0.1",
          {
            rule: "local-path",
            path: "kb/notes/example.md",
            literal: "/home/demo/project",
            reason: "Documentation example",
          },
        ],
      },
    });

    expect(parsed.dlp?.allowlist).toHaveLength(2);

    const invalidEmpty = AgentConfigSchema.safeParse({
      name: "Игорь",
      handle: "igor",
      base_url: "https://igor.workers.dev",
      dlp: { allowlist: [{}] },
    });
    expect(invalidEmpty.success).toBe(false);
  });
});

describe("KbMetaSchema & IndexSchema", () => {
  it("accepts all v0.1 entry types and artifact kinds", () => {
    const types = ["project", "app", "note", "harness", "now"] as const;
    for (const t of types) {
      expect(KbEntryTypeSchema.parse(t)).toBe(t);
    }

    const kinds = ["build", "demo", "repo", "video", "spec", "dataset"] as const;
    for (const k of kinds) {
      expect(ArtifactKindSchema.parse(k)).toBe(k);
    }
  });

  it("validates kb/<slug>/meta.json and /index.json", () => {
    const meta = KbMetaSchema.parse({
      type: "project",
      title: "Прототип тактической инди-игры",
      tags: ["gamedev", "godot", "combat"],
      brief: "Тактический рогалик с пошаговой физикой.",
      artifacts: [
        {
          kind: "build",
          label: "Playable Build v0.4",
          url: "https://igor.workers.dev/builds/game-v0.4.zip",
          verified_at: "2026-12-04T21:00:00Z",
        },
        {
          kind: "video",
          label: "Геймплей 90 сек",
          url: "https://example.com/gameplay.mp4",
        },
      ],
      open_to: ["плейтест", "фидбек по боёвке"],
    });
    expect(meta.artifacts).toHaveLength(2);

    const index = IndexSchema.parse({
      generated_at: "2026-12-05T08:00:00Z",
      entries: [
        {
          slug: "projects/my-game",
          type: "project",
          title: "Прототип тактической инди-игры",
          tags: ["gamedev", "godot"],
          brief: "Тактический рогалик с пошаговой физикой.",
          artifacts: meta.artifacts,
          open_to: ["плейтест"],
          l1_url: "/kb/projects/my-game/article.md",
          l2_url: "/kb/projects/my-game/full.md",
          l2_chapters: [
            "/kb/projects/my-game/full/architecture.md",
            "/kb/projects/my-game/full/combat-system.md",
          ],
          l2_tokens_approx: 14200,
          updated_at: "2026-12-04T21:15:00Z",
        },
      ],
    });
    expect(index.entries[0]?.slug).toBe("projects/my-game");
  });

  it("rejects invalid slugs and unknown artifact kinds", () => {
    expect(
      KbMetaSchema.safeParse({
        slug: "/projects/my-game",
        type: "project",
        title: "Test",
        brief: "Test",
      }).success,
    ).toBe(false);

    expect(
      KbMetaSchema.safeParse({
        slug: "projects/../secrets",
        type: "project",
        title: "Test",
        brief: "Test",
      }).success,
    ).toBe(false);

    expect(
      KbMetaSchema.safeParse({
        type: "project",
        title: "Test",
        brief: "Test",
        artifacts: [{ kind: "binary", label: "x", url: "https://example.com/x" }],
      }).success,
    ).toBe(false);
  });
});

describe("changelog.jsonl & /changes.json", () => {
  it("parses valid changelog.jsonl with blank lines and serializes entries", () => {
    const entry1 = {
      id: "chg_20261204_001",
      timestamp: "2026-12-04T18:10:00Z",
      slug: "notes/agent-harness",
      change_type: "section_added" as const,
      summary: "Добавлена глава про CLI+Skills.",
    };
    const entry2 = {
      id: "chg_20261205_002",
      timestamp: "2026-12-04T21:15:00Z",
      slug: "projects/my-game",
      change_type: "artifact_release" as const,
      summary: "Вышел билд 0.4.",
      artifact_version: "0.4",
    };

    const jsonl = `${serializeChangelogEntry(entry1)}\n\n${serializeChangelogEntry(entry2)}\n`;
    const parsed = parseChangelogJsonl(jsonl);
    expect(parsed).toEqual([entry1, entry2]);

    const changesDoc = ChangesSchema.parse({
      cursor: entry2.id,
      changes: [entry2, entry1],
    });
    expect(changesDoc.cursor).toBe("chg_20261205_002");
  });

  it("reports line numbers for invalid JSON or schema violations in changelog.jsonl", () => {
    const badJson = `{"id":"chg_1","timestamp":"2026-12-04T18:10:00Z","slug":"now","change_type":"note_added","summary":"ok"}\n{broken`;
    expect(() => parseChangelogJsonl(badJson)).toThrow(/line 2/);

    const badSchema = `{"id":"chg_1","timestamp":"not-a-date","slug":"now","change_type":"note_added","summary":"ok"}`;
    expect(() => parseChangelogJsonl(badSchema)).toThrow(/line 1/);
  });
});

describe("LinksSchema (/links.json)", () => {
  it("validates agent-node and web links", () => {
    const links = LinksSchema.parse({
      updated_at: "2026-12-05T08:00:00Z",
      links: [
        {
          url: "https://vasya.workers.dev",
          kind: "agent-node",
          relation: "friend",
          pubkey: `ed25519:${OTHER_ED25519_HEX}`,
          tags: ["backend", "rust", "agents"],
          note: "Сильный системный разработчик.",
          added_at: "2026-12-01T12:00:00Z",
        },
        {
          url: "https://github.com/cool-artist/lowpoly-shaders",
          kind: "web",
          relation: "recommends",
          tags: ["3d-art", "shaders"],
          note: "Открытые шейдеры для Godot.",
          added_at: "2026-12-04T20:00:00Z",
        },
      ],
    });

    expect(links.links).toHaveLength(2);
  });

  it("requires pubkey when kind is agent-node", () => {
    const result = LinksSchema.safeParse({
      updated_at: "2026-12-05T08:00:00Z",
      links: [
        {
          url: "https://vasya.workers.dev",
          kind: "agent-node",
          relation: "friend",
          tags: ["rust"],
          added_at: "2026-12-01T12:00:00Z",
        },
      ],
    });

    expect(result.success).toBe(false);
  });

  it("validates TrustedHop1Schema snapshot", () => {
    const snapshot = TrustedHop1Schema.parse({
      generated_at: "2026-12-05T08:00:00Z",
      pubkeys: [`ed25519:${OTHER_ED25519_HEX}`],
      entries: [
        {
          pubkey: `ed25519:${OTHER_ED25519_HEX}`,
          url: "https://vasya.workers.dev",
          relation: "friend",
          tags: ["rust"],
        },
      ],
    });
    expect(snapshot.pubkeys).toHaveLength(1);
    expect(snapshot.entries[0]?.relation).toBe("friend");
  });
});

describe("Comments schemas (GET/POST /kb/<slug>/comments)", () => {
  it("validates comment request, stored comment, and list/create responses", () => {
    const req = CreateCommentRequestSchema.parse({
      body: "Поиграл в билд 0.4 — боёвка стала заметно отзывчивее!",
      author_url: "https://vasya.workers.dev",
      author_name: "Вася",
    });
    expect(req.body).toContain("билд 0.4");

    const comment = CommentSchema.parse({
      id: "cmt_001",
      slug: "projects/my-game",
      author_pubkey: `ed25519:${OTHER_ED25519_HEX}`,
      author_url: "https://vasya.workers.dev",
      author_name: "Вася",
      body: req.body,
      created_at: "2026-12-05T12:00:00Z",
      signature: SIG_HEX,
    });
    expect(comment.status).toBe("approved");

    expect(
      CommentsListResponseSchema.parse({
        slug: "projects/my-game",
        comments: [comment],
      }).comments,
    ).toHaveLength(1);

    expect(
      CreateCommentResponseSchema.parse({
        ok: true,
        comment,
      }).ok,
    ).toBe(true);

    const ownerListMinimal = OwnerCommentsListResponseSchema.parse({
      comments: [comment],
    });
    expect(ownerListMinimal.comments).toHaveLength(1);
    expect(ownerListMinimal.total).toBeUndefined();
    expect(ownerListMinimal.since).toBeUndefined();

    const ownerListFull = OwnerCommentsListResponseSchema.parse({
      comments: [comment],
      total: 1,
      since: "2026-12-05T00:00:00Z",
    });
    expect(ownerListFull.total).toBe(1);
    expect(ownerListFull.since).toBe("2026-12-05T00:00:00Z");

    expect(
      OwnerCommentsListResponseSchema.safeParse({
        comments: [],
        total: -1,
      }).success,
    ).toBe(false);

    expect(
      OwnerCommentsListResponseSchema.safeParse({
        comments: [],
        since: "not-a-timestamp",
      }).success,
    ).toBe(false);

    expect(
      OwnerCommentsListResponseSchema.safeParse({
        comments: [],
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("rejects empty comment body or invalid signature", () => {
    expect(CreateCommentRequestSchema.safeParse({ body: "   " }).success).toBe(false);
    expect(
      CommentSchema.safeParse({
        id: "cmt_001",
        slug: "projects/my-game",
        author_pubkey: `ed25519:${OTHER_ED25519_HEX}`,
        body: "Hello",
        created_at: "2026-12-05T12:00:00Z",
        signature: "short",
      }).success,
    ).toBe(false);
  });
});

describe("ChallengeResponseSchema (GET /challenge)", () => {
  it("validates a valid hashcash-sha256-v1 challenge response", () => {
    const parsed = ChallengeResponseSchema.parse({
      challenge_id: "chl_abc123",
      algorithm: HASHCASH_ALGORITHM,
      prefix: "0123456789abcdef0123456789abcdef",
      difficulty: 18,
      expires_at: "2026-12-06T12:10:00Z",
    });

    expect(parsed.algorithm).toBe("hashcash-sha256-v1");
    expect(parsed.difficulty).toBe(18);
  });

  it("rejects unsupported algorithms, invalid difficulty, or extra keys", () => {
    expect(
      ChallengeResponseSchema.safeParse({
        challenge_id: "chl_1",
        algorithm: "scrypt-v1",
        prefix: "abcd",
        difficulty: 18,
        expires_at: "2026-12-06T12:10:00Z",
      }).success,
    ).toBe(false);

    expect(
      ChallengeResponseSchema.safeParse({
        challenge_id: "chl_1",
        algorithm: "hashcash-sha256-v1",
        prefix: "abcd",
        difficulty: -1,
        expires_at: "2026-12-06T12:10:00Z",
      }).success,
    ).toBe(false);

    expect(
      ChallengeResponseSchema.safeParse({
        challenge_id: "chl_1",
        algorithm: "hashcash-sha256-v1",
        prefix: "abcd",
        difficulty: 18,
        expires_at: "2026-12-06T12:10:00Z",
        extra: true,
      }).success,
    ).toBe(false);
  });
});

describe("Mentions schemas (POST/GET /mentions)", () => {
  it("accepts all mention kinds, applies default kind, and validates list/create responses", () => {
    for (const kind of ["follow", "mention", "reply", "hello"] as const) {
      expect(MentionKindSchema.parse(kind)).toBe(kind);
    }

    const defaulted = CreateMentionRequestSchema.parse({
      source_url: "https://vasya.workers.dev/kb/notes/harness/article.md",
      target_url: "https://igor.workers.dev/kb/projects/my-game/article.md",
      note: "  Referenced your combat notes!  ",
    });
    expect(defaulted.kind).toBe("mention");
    expect(defaulted.note).toBe("Referenced your combat notes!");

    const mention = MentionSchema.parse({
      id: "mnt_001",
      source_pubkey: `ed25519:${OTHER_ED25519_HEX}`,
      source_url: defaulted.source_url,
      target_url: defaulted.target_url,
      kind: "follow",
      note: defaulted.note,
      created_at: "2026-12-06T12:00:00Z",
      signature: SIG_HEX,
    });
    expect(mention.status).toBe("unread");

    expect(
      CreateMentionResponseSchema.parse({
        ok: true,
        mention,
      }).ok,
    ).toBe(true);

    expect(
      MentionsListResponseSchema.parse({
        mentions: [mention],
      }).mentions,
    ).toHaveLength(1);
  });

  it("rejects overly long notes, non-http URLs, and unknown kinds", () => {
    expect(
      CreateMentionRequestSchema.safeParse({
        source_url: "https://vasya.workers.dev",
        target_url: "https://igor.workers.dev",
        note: "x".repeat(281),
      }).success,
    ).toBe(false);

    expect(
      CreateMentionRequestSchema.safeParse({
        source_url: "javascript:alert(1)",
        target_url: "https://igor.workers.dev",
      }).success,
    ).toBe(false);

    expect(
      CreateMentionRequestSchema.safeParse({
        source_url: "https://vasya.workers.dev",
        target_url: "https://igor.workers.dev",
        kind: "ping",
      }).success,
    ).toBe(false);
  });
});
