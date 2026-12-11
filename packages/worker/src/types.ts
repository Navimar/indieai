/**
 * Minimal Cloudflare Workers binding types for `@agentroll/worker`.
 * Keeps the Worker package self-contained without requiring runtime polyfills.
 */

export interface AssetsFetcher {
  fetch(input: Request | URL | string): Promise<Response>;
}

export interface D1Meta {
  changes?: number;
  duration?: number;
  last_row_id?: number;
  rows_read?: number;
  rows_written?: number;
}

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: D1Meta;
  error?: string;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]>;
  exec?(query: string): Promise<{ count: number; duration: number }>;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerEnv {
  /** Cloudflare Workers Static Assets binding (`dist/`). */
  ASSETS?: AssetsFetcher;
  /** Cloudflare D1 database binding (`migrations/0001_init.sql`). */
  DB?: D1Database;
  /**
   * Optional JSON string containing trusted 1st-circle Ed25519 pubkeys.
   * When omitted, the Worker reads `/trusted-hop1.json` from Static Assets.
   */
  TRUSTED_HOP1_JSON?: string;
  /** Maximum accepted raw byte size for `POST /kb/<slug>/comments` and `POST /mentions` body (default: 8192). */
  MAX_COMMENT_BODY_BYTES?: string;
  /** Hashcash difficulty in leading zero bits for `GET /challenge` (default: 18). */
  CHALLENGE_DIFFICULTY?: string;
}

export interface WorkerOptions {
  /** Override current time in milliseconds (for deterministic tests). */
  now?: () => number;
  /** Override max POST body size in bytes (default: 8192). */
  maxBodyBytes?: number;
  /** Override signed request timestamp window in seconds (default: 300 = ±5 min). */
  timestampToleranceSeconds?: number;
  /** Override Hashcash difficulty in leading zero bits (default: 18). */
  challengeDifficulty?: number;
  /** Override Hashcash challenge TTL in seconds (default: 600 = 10 min). */
  challengeTtlSeconds?: number;
}
