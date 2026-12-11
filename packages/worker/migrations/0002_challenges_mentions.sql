-- Personal Agent Site Kit (v0.1)
-- Hashcash anti-spam challenges & mentions schema for Cloudflare D1 (SQLite)

CREATE TABLE IF NOT EXISTS challenges (
  id TEXT PRIMARY KEY,
  prefix TEXT NOT NULL,
  difficulty INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_challenges_expires_at
  ON challenges (expires_at);

CREATE TABLE IF NOT EXISTS mentions (
  id TEXT PRIMARY KEY,
  source_pubkey TEXT NOT NULL,
  source_url TEXT NOT NULL,
  target_url TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('follow', 'mention', 'reply', 'hello')),
  note TEXT,
  created_at TEXT NOT NULL,
  signature TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'archived'))
);

CREATE INDEX IF NOT EXISTS idx_mentions_created_at
  ON mentions (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mentions_source_pubkey_created_at
  ON mentions (source_pubkey, created_at DESC);
