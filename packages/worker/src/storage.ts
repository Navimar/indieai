import type { Comment, CommentStatus } from "@agentroll/protocol";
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
