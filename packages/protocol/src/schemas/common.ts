import { z } from "zod";

export const PROTOCOL_VERSION = "0.1.0" as const;

/** 32 bytes encoded as 64 lowercase hexadecimal characters. */
export const HEX_32_REGEX = /^[0-9a-f]{64}$/;

/** 64 bytes encoded as 128 lowercase hexadecimal characters (e.g. Ed25519 signature). */
export const HEX_64_REGEX = /^[0-9a-f]{128}$/;

/** Canonical Ed25519 agent identifier: `ed25519:<64-char-lowercase-hex>`. */
export const ED25519_ID_REGEX = /^ed25519:[0-9a-f]{64}$/;

/** Node handle: lowercase alphanumeric, hyphens, underscores. */
export const HANDLE_REGEX = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Multi-segment knowledge base slug (e.g. `now`, `projects/my-game`, `notes/agent-harness`).
 * Disallows leading/trailing slashes, empty segments, uppercase letters, and path traversal.
 */
export const SLUG_REGEX =
  /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\/[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)*$/;

export const Hex32Schema = z
  .string()
  .regex(HEX_32_REGEX, "Expected 32 bytes as 64 lowercase hex characters");

export const Hex64Schema = z
  .string()
  .regex(HEX_64_REGEX, "Expected 64 bytes as 128 lowercase hex characters");

export const Ed25519IdSchema = z
  .string()
  .regex(
    ED25519_ID_REGEX,
    'Expected agent id in format "ed25519:<64 lowercase hex chars>"',
  );

export const IsoDateTimeSchema = z.string().datetime({ offset: true });

export const HttpUrlSchema = z
  .string()
  .url("Expected a valid URL")
  .refine(
    (value) => value.startsWith("https://") || value.startsWith("http://"),
    "URL must use http:// or https://",
  );

export const RelativePathSchema = z
  .string()
  .min(1)
  .refine((value) => value.startsWith("/"), 'Path must start with "/"');

export const HandleSchema = z
  .string()
  .regex(
    HANDLE_REGEX,
    "Handle must start with a lowercase letter or digit and contain only [a-z0-9_-]",
  );

export const SlugSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(
    SLUG_REGEX,
    "Slug must be lowercase alphanumeric segments separated by '/' without leading/trailing slashes",
  );

export const TagSchema = z.string().trim().min(1).max(64);
