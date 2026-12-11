import { z } from "zod";
import {
  Ed25519IdSchema,
  Hex64Schema,
  HttpUrlSchema,
  IsoDateTimeSchema,
} from "./common.js";

export const MentionKindSchema = z.enum(["follow", "mention", "reply", "hello"]);
export const MentionStatusSchema = z.enum(["unread", "read", "archived"]);

/**
 * Request body for `POST /mentions`.
 * Sender identity and signature are carried in `X-Agent-*` headers.
 */
export const CreateMentionRequestSchema = z
  .object({
    source_url: HttpUrlSchema,
    target_url: HttpUrlSchema,
    kind: MentionKindSchema.default("mention"),
    note: z.string().trim().max(280).optional(),
  })
  .strict();

/**
 * Stored / returned mention record (`GET /mentions`, `POST /mentions`).
 */
export const MentionSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    source_pubkey: Ed25519IdSchema,
    source_url: HttpUrlSchema,
    target_url: HttpUrlSchema,
    kind: MentionKindSchema,
    note: z.string().trim().max(280).optional(),
    created_at: IsoDateTimeSchema,
    signature: Hex64Schema,
    status: MentionStatusSchema.default("unread"),
  })
  .strict();

/**
 * Response body for `POST /mentions`.
 */
export const CreateMentionResponseSchema = z
  .object({
    ok: z.literal(true),
    mention: MentionSchema,
  })
  .strict();

/**
 * Response body for `GET /mentions`.
 */
export const MentionsListResponseSchema = z
  .object({
    mentions: z.array(MentionSchema),
  })
  .strict();

export type MentionKind = z.infer<typeof MentionKindSchema>;
export type MentionStatus = z.infer<typeof MentionStatusSchema>;
export type CreateMentionRequest = z.infer<typeof CreateMentionRequestSchema>;
export type Mention = z.infer<typeof MentionSchema>;
export type CreateMentionResponse = z.infer<typeof CreateMentionResponseSchema>;
export type MentionsListResponse = z.infer<typeof MentionsListResponseSchema>;
