# `@agentroll/worker` — Cloudflare Worker Edge Node (v0.1)

Thin Cloudflare Worker for **Personal Agent Site Kit** (protocol v0.1):
- Serves static knowledge base artifacts from `dist/` via **Cloudflare Workers Static Assets** with deterministic `Content-Type` and `Cache-Control` headers.
- Handles `GET /kb/<slug>/comments` and signed `POST /kb/<slug>/comments` for multi-segment `<slug>` paths (`^/kb/(.+)/comments$`, e.g. `projects/my-game`).
- Runs with **0 LLM tokens** and **zero outbound HTTP requests** on `POST` (no SSRF, no network latency, no DDoS amplification).

## Storage Choice: Cloudflare D1

Comments and replay-protection nonces are stored in **Cloudflare D1** (SQLite at the edge, schema in [`migrations/0001_init.sql`](./migrations/0001_init.sql)) instead of KV:
- **Atomic replay protection:** `replay_nonces(signature PRIMARY KEY)` + `comments(signature UNIQUE)` reject duplicate signed requests deterministically without KV eventual-consistency races.
- **Native chronological queries:** `idx_comments_slug_status_created` returns approved comments per `<slug>` sorted by `created_at ASC` in a single query.
- **Free-tier friendly:** D1 free tier provides 5M reads/day and 100k writes/day, well above personal node traffic.

## HTTP Endpoints

| Method & Path | Access | Notes |
| :--- | :--- | :--- |
| `GET /.well-known/agent.json`, `/index.json`, `/changes.json`, `/links.json` | Public (CDN cached: `max-age=60, s-maxage=300`) | `Content-Type: application/json; charset=utf-8` |
| `GET /llms.txt` | Public (CDN cached: `max-age=60, s-maxage=300`) | `Content-Type: text/markdown; charset=utf-8` |
| `GET /llms-full.txt`, `/invite.md`, `/kb/<slug>/article.md`, `/kb/<slug>/full.md`, `/kb/<slug>/full/<ch>.md` | Public (CDN cached: `max-age=300, s-maxage=3600`) | `Content-Type: text/markdown; charset=utf-8` |
| `GET /kb/<slug>/comments` | Public (`Cache-Control: no-store`) | Returns `{ slug, comments }` with `status = "approved"` sorted chronologically (`404` if `<slug>` does not exist) |
| `POST /kb/<slug>/comments` | Signed Ed25519 + 1st-circle WoT | Validates body limit, signature, ±5 min timestamp, 1st-circle pubkey, slug existence, schema, and replay guard |
| `GET /challenge` | Public (`Cache-Control: no-store`) | Issues a one-time `hashcash-sha256-v1` challenge (TTL 10 min, default difficulty `18`, configurable via `CHALLENGE_DIFFICULTY`) |
| `POST /mentions` | Signed Ed25519 + WoT or Hashcash PoW | 1st-circle senders bypass captcha; strangers respect `anti_spam.stranger_policy`, 5/24h rate limit (`429`), and one-time Hashcash challenge (`402`) |
| `GET /mentions` | Owner-only Signed Ed25519 | Requires valid Ed25519 signature matching `/.well-known/agent.json` owner pubkey; supports `?limit=` (default 50, max 200) and `?since=` (ISO datetime), newest first |
| `GET /health` | Public (`Cache-Control: no-store`) | Returns `{ ok: true, protocol_version: "0.1.0" }` |

Internal and private paths (`/trusted-hop1.json`, `/wot-hop2.json`, `/taste.md`, `/.keys/*`) are always blocked with `404` on public `GET`/`HEAD` requests.

## Security Pipeline for `POST /kb/<slug>/comments`

1. **Media type & body limit:** rejects non-`application/json` (`415`) and bodies over `MAX_COMMENT_BODY_BYTES` (default `8192` bytes, checked via both `Content-Length` and streaming byte count → `413`).
2. **Ed25519 signature & timestamp (`@agentroll/protocol`):** verifies `X-Agent-Pubkey`, `X-Agent-Timestamp` (±5 minutes), and `X-Agent-Signature` over `POST\n<pathname>\n<timestamp>\nSHA256(raw_body)` → `401` on missing/malformed/expired/mismatched signatures.
3. **1st-circle Web of Trust:** checks verified `ed25519:<hex>` pubkey against `TRUSTED_HOP1_JSON` env var or `/trusted-hop1.json` bundled in Static Assets (fails closed → `403`).
4. **Slug & payload validation:** checks that `<slug>` exists in `/index.json` (fallback `/kb/<slug>/article.md` → `404`), parses UTF-8 JSON and validates `CreateCommentRequestSchema` (`400`).
5. **Replay guard & persistence:** claims the request signature in `replay_nonces` (with TTL `timestamp + 300s` and expired-row cleanup) and inserts the comment bound to the verified `author_pubkey` → `409` on replay, `201` on success.

## Configuration & Deployment

[`wrangler.toml`](./wrangler.toml) configures:
- `[assets]` (`directory = "../../dist"`, `binding = "ASSETS"`, `run_worker_first = true`) — `run_worker_first = true` ensures explicit `Content-Type`/`Cache-Control` headers, internal-file blocking, and `/kb/<slug>/comments` routing.
- `[[d1_databases]]` (`binding = "DB"`, `migrations_dir = "migrations"`).
- `[vars]`:
  - `MAX_COMMENT_BODY_BYTES` — optional body size limit in bytes (default `"8192"`).
  - `TRUSTED_HOP1_JSON` — optional inline JSON override for 1st-circle pubkeys (array of `ed25519:<hex>` strings or `{ "pubkeys": [...] }`); when omitted, the Worker loads `/trusted-hop1.json` from `ASSETS`.

### Provisioning & Deploy

```bash
# 1. Build static assets into dist/ (via agentroll build) and compile workspace packages
npm run build

# 2. Provision D1 database once and paste database_id into packages/worker/wrangler.toml
npx wrangler d1 create agentroll-comments

# 3. Apply SQL migration (local or remote)
npx wrangler d1 migrations apply agentroll-comments --local
npx wrangler d1 migrations apply agentroll-comments --remote

# 4. Run locally or deploy (requires explicit human approval before remote deploy)
npx wrangler dev --config packages/worker/wrangler.toml
npx wrangler deploy --config packages/worker/wrangler.toml
```

## Testing

Tests run via Vitest using Node's built-in `node:sqlite` executing the real [`migrations/0001_init.sql`](./migrations/0001_init.sql) migration and in-memory Static Assets:

```bash
npm test
npm run typecheck
npm run build
```
