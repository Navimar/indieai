import { z } from "zod";
import {
  Ed25519IdSchema,
  Hex64Schema,
  HttpUrlSchema,
  IsoDateTimeSchema,
  SlugSchema,
} from "./common.js";

export const CommentStatusSchema = z.enum(["approved", "pending", "rejected"]);

/**
 * Stored / returned comment record (`GET /kb/<slug>/comments`).
 */
export const CommentSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    slug: SlugSchema,
    author_pubkey: Ed25519IdSchema,
    author_url: HttpUrlSchema.optional(),
    author_name: z.string().trim().min(1).max(120).optional(),
    body: z.string().trim().min(1).max(10_000),
    reply_to: z.string().trim().min(1).max(128).nullable().optional(),
    created_at: IsoDateTimeSchema,
    signature: Hex64Schema,
    status: CommentStatusSchema.default("approved"),
  })
  .strict();

/**
 * Request body for `POST /kb/<slug>/comments`.
 * Author identity and signature are carried in `X-Agent-*` headers.
 */
export const CreateCommentRequestSchema = z
  .object({
    body: z.string().trim().min(1).max(10_000),
    author_url: HttpUrlSchema.optional(),
    author_name: z.string().trim().min(1).max(120).optional(),
    reply_to: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();

/**
 * Response body for `GET /kb/<slug>/comments`.
 */
export const CommentsListResponseSchema = z
  .object({
    slug: SlugSchema,
    comments: z.array(CommentSchema),
  })
  .strict();

/**
 * Response body for owner-only `GET /comments`.
 */
export const OwnerCommentsListResponseSchema = z
  .object({
    comments: z.array(CommentSchema),
    total: z.number().int().nonnegative().optional(),
    since: IsoDateTimeSchema.optional(),
  })
  .strict();

/**
 * Response body for `POST /kb/<slug>/comments`.
 */
export const CreateCommentResponseSchema = z
  .object({
    ok: z.literal(true),
    comment: CommentSchema,
  })
  .strict();

export type CommentStatus = z.infer<typeof CommentStatusSchema>;
export type Comment = z.infer<typeof CommentSchema>;
export type CreateCommentRequest = z.infer<typeof CreateCommentRequestSchema>;
export type CommentsListResponse = z.infer<typeof CommentsListResponseSchema>;
export type OwnerCommentsListResponse = z.infer<typeof OwnerCommentsListResponseSchema>;
export type CreateCommentResponse = z.infer<typeof CreateCommentResponseSchema>;
