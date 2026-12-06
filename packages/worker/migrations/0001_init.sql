-- Personal Agent Site Kit (v0.1)
-- Comments & replay-protection schema for Cloudflare D1 (SQLite)

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  author_pubkey TEXT NOT NULL,
  author_url TEXT,
  author_name TEXT,
  body TEXT NOT NULL,
  reply_to TEXT,
  created_at TEXT NOT NULL,
  signature TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'pending', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_comments_slug_status_created
  ON comments (slug, status, created_at ASC);

CREATE TABLE IF NOT EXISTS replay_nonces (
  signature TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_replay_nonces_expires_at
  ON replay_nonces (expires_at);
