import {
  verifyHashcash,
  type Comment,
  type CommentStatus,
  type Mention,
  type MentionKind,
  type MentionStatus,
} from "@agentroll/protocol";
import type { D1Database } from "./types.js";

interface CommentRow {
  id: string;
  slug: string;
  author_pubkey: string;
  author_url: string | null;
  author_name: string | null;
  body: string;
  reply_to: string | null;
  created_at: string;
  signature: string;
  status: CommentStatus;
}

interface ChallengeRow {
  id: string;
  prefix: string;
  difficulty: number;
  expires_at: number;
  used_at: number | null;
}

interface MentionRow {
  id: string;
  source_pubkey: string;
  source_url: string;
  target_url: string;
  kind: MentionKind;
  note: string | null;
  created_at: string;
  signature: string;
  status: MentionStatus;
}

function rowToComment(row: CommentRow): Comment {
  const comment: Comment = {
    id: row.id,
    slug: row.slug,
    author_pubkey: row.author_pubkey,
    body: row.body,
    created_at: row.created_at,
    signature: row.signature,
    status: row.status,
  };
  if (row.author_url !== null) {
    comment.author_url = row.author_url;
  }
  if (row.author_name !== null) {
    comment.author_name = row.author_name;
  }
  if (row.reply_to !== null) {
    comment.reply_to = row.reply_to;
  }
  return comment;
}

function rowToMention(row: MentionRow): Mention {
  const mention: Mention = {
    id: row.id,
    source_pubkey: row.source_pubkey,
    source_url: row.source_url,
    target_url: row.target_url,
    kind: row.kind,
    created_at: row.created_at,
    signature: row.signature,
    status: row.status,
  };
  if (row.note !== null) {
    mention.note = row.note;
  }
  return mention;
}

function isUniqueConstraintError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.toLowerCase().includes("unique");
}

/**
 * List approved comments for a knowledge base slug, sorted chronologically.
 */
export async function listApprovedComments(
  db: D1Database,
  slug: string,
): Promise<Comment[]> {
  const result = await db
    .prepare(
      `SELECT id, slug, author_pubkey, author_url, author_name, body, reply_to, created_at, signature, status
       FROM comments
       WHERE slug = ? AND status = 'approved'
       ORDER BY created_at ASC, rowid ASC`,
    )
    .bind(slug)
    .all<CommentRow>();

  return result.results.map(rowToComment);
}

/**
 * List comments across all knowledge base slugs sorted newest-first,
 * with optional `since` filter (`created_at > since`) and `limit`.
 */
export async function listOwnerComments(
  db: D1Database,
  options: { limit: number; since?: string },
): Promise<Comment[]> {
  const result = options.since
    ? await db
        .prepare(
          `SELECT id, slug, author_pubkey, author_url, author_name, body, reply_to, created_at, signature, status
           FROM comments
           WHERE created_at > ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .bind(options.since, options.limit)
        .all<CommentRow>()
    : await db
        .prepare(
          `SELECT id, slug, author_pubkey, author_url, author_name, body, reply_to, created_at, signature, status
           FROM comments
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .bind(options.limit)
        .all<CommentRow>();

  return result.results.map(rowToComment);
}

export type SaveCommentResult =
  | { ok: true }
  | { ok: false; reason: "replay_detected" };

/**
 * Atomically record the request signature in `replay_nonces` and persist the comment.
 * Rejects duplicate signatures within the replay window (and globally via UNIQUE index).
 */
export async function saveCommentWithReplayGuard(
  db: D1Database,
  comment: Comment,
  options: { nowSeconds: number; expiresAtSeconds: number },
): Promise<SaveCommentResult> {
  // Best-effort cleanup of expired nonces to keep the table bounded.
  await db
    .prepare("DELETE FROM replay_nonces WHERE expires_at < ?")
    .bind(options.nowSeconds)
    .run();

  const claim = await db
    .prepare(
      "INSERT OR IGNORE INTO replay_nonces (signature, expires_at) VALUES (?, ?)",
    )
    .bind(comment.signature, options.expiresAtSeconds)
    .run();

  if ((claim.meta.changes ?? 0) === 0) {
    return { ok: false, reason: "replay_detected" };
  }

  try {
    await db
      .prepare(
        `INSERT INTO comments (
           id, slug, author_pubkey, author_url, author_name,
           body, reply_to, created_at, signature, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        comment.id,
        comment.slug,
        comment.author_pubkey,
        comment.author_url ?? null,
        comment.author_name ?? null,
        comment.body,
        comment.reply_to ?? null,
        comment.created_at,
        comment.signature,
        comment.status,
      )
      .run();
    return { ok: true };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return { ok: false, reason: "replay_detected" };
    }
    // Roll back the claimed nonce on unexpected insert failure.
    await db
      .prepare("DELETE FROM replay_nonces WHERE signature = ?")
      .bind(comment.signature)
      .run();
    throw err;
  }
}

/**
 * Persist a newly issued Hashcash challenge after purging expired rows.
 */
export async function createChallenge(
  db: D1Database,
  challenge: {
    id: string;
    prefix: string;
    difficulty: number;
    expiresAtSeconds: number;
  },
  nowSeconds: number,
): Promise<void> {
  await db
    .prepare("DELETE FROM challenges WHERE expires_at < ?")
    .bind(nowSeconds)
    .run();

  await db
    .prepare(
      `INSERT INTO challenges (id, prefix, difficulty, expires_at, used_at)
       VALUES (?, ?, ?, ?, NULL)`,
    )
    .bind(
      challenge.id,
      challenge.prefix,
      challenge.difficulty,
      challenge.expiresAtSeconds,
    )
    .run();
}

export type ConsumeChallengeResult =
  | { ok: true }
  | {
      ok: false;
      reason: "not_found_or_expired" | "already_used" | "invalid_solution";
    };

/**
 * Verify a Hashcash solution against a stored challenge and atomically mark it used.
 */
export async function verifyAndConsumeChallenge(
  db: D1Database,
  input: {
    challengeId: string;
    nonce: string;
    nowSeconds: number;
  },
): Promise<ConsumeChallengeResult> {
  const row = await db
    .prepare(
      `SELECT id, prefix, difficulty, expires_at, used_at
       FROM challenges
       WHERE id = ?`,
    )
    .bind(input.challengeId)
    .first<ChallengeRow>();

  if (!row || row.expires_at < input.nowSeconds) {
    return { ok: false, reason: "not_found_or_expired" };
  }
  if (row.used_at !== null) {
    return { ok: false, reason: "already_used" };
  }

  const valid = await verifyHashcash(row.prefix, input.nonce, row.difficulty);
  if (!valid) {
    return { ok: false, reason: "invalid_solution" };
  }

  const consumed = await db
    .prepare(
      `UPDATE challenges
       SET used_at = ?
       WHERE id = ? AND used_at IS NULL AND expires_at >= ?`,
    )
    .bind(input.nowSeconds, row.id, input.nowSeconds)
    .run();

  if ((consumed.meta.changes ?? 0) !== 1) {
    return { ok: false, reason: "already_used" };
  }

  return { ok: true };
}

/**
 * Check whether a signed mention signature has already been seen in `replay_nonces` or `mentions`.
 */
export async function isMentionSignatureReplayed(
  db: D1Database,
  signature: string,
): Promise<boolean> {
  const existing = await db
    .prepare(
      `SELECT 1 AS found FROM replay_nonces WHERE signature = ?
       UNION ALL
       SELECT 1 AS found FROM mentions WHERE signature = ?
       LIMIT 1`,
    )
    .bind(signature, signature)
    .first<{ found: number }>();

  return existing !== null;
}

/**
 * Count mentions submitted by `sourcePubkey` since `sinceIso` (inclusive).
 */
export async function countRecentMentionsByPubkey(
  db: D1Database,
  sourcePubkey: string,
  sinceIso: string,
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM mentions
       WHERE source_pubkey = ? AND created_at >= ?`,
    )
    .bind(sourcePubkey, sinceIso)
    .first<{ cnt: number | string }>();

  return Number(row?.cnt ?? 0);
}

export type SaveMentionResult =
  | { ok: true }
  | { ok: false; reason: "replay_detected" };

/**
 * Atomically record the request signature in `replay_nonces` and persist the mention.
 */
export async function saveMentionWithReplayGuard(
  db: D1Database,
  mention: Mention,
  options: { nowSeconds: number; expiresAtSeconds: number },
): Promise<SaveMentionResult> {
  await db
    .prepare("DELETE FROM replay_nonces WHERE expires_at < ?")
    .bind(options.nowSeconds)
    .run();

  const claim = await db
    .prepare(
      "INSERT OR IGNORE INTO replay_nonces (signature, expires_at) VALUES (?, ?)",
    )
    .bind(mention.signature, options.expiresAtSeconds)
    .run();

  if ((claim.meta.changes ?? 0) === 0) {
    return { ok: false, reason: "replay_detected" };
  }

  try {
    await db
      .prepare(
        `INSERT INTO mentions (
           id, source_pubkey, source_url, target_url,
           kind, note, created_at, signature, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        mention.id,
        mention.source_pubkey,
        mention.source_url,
        mention.target_url,
        mention.kind,
        mention.note ?? null,
        mention.created_at,
        mention.signature,
        mention.status,
      )
      .run();
    return { ok: true };
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return { ok: false, reason: "replay_detected" };
    }
    await db
      .prepare("DELETE FROM replay_nonces WHERE signature = ?")
      .bind(mention.signature)
      .run();
    throw err;
  }
}

/**
 * List received mentions sorted newest-first, with optional `since` filter and `limit`.
 */
export async function listMentions(
  db: D1Database,
  options: { limit: number; sinceIso?: string },
): Promise<Mention[]> {
  const result = options.sinceIso
    ? await db
        .prepare(
          `SELECT id, source_pubkey, source_url, target_url, kind, note, created_at, signature, status
           FROM mentions
           WHERE created_at > ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .bind(options.sinceIso, options.limit)
        .all<MentionRow>()
    : await db
        .prepare(
          `SELECT id, source_pubkey, source_url, target_url, kind, note, created_at, signature, status
           FROM mentions
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .bind(options.limit)
        .all<MentionRow>();

  return result.results.map(rowToMention);
}
