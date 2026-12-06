import { z } from "zod";
import {
  HttpUrlSchema,
  IsoDateTimeSchema,
  RelativePathSchema,
  SlugSchema,
  TagSchema,
} from "./common.js";

export const KbEntryTypeSchema = z.enum([
  "project",
  "app",
  "note",
  "harness",
  "now",
]);

export const ArtifactKindSchema = z.enum([
  "build",
  "demo",
  "repo",
  "video",
  "spec",
  "dataset",
]);

export const ArtifactSchema = z
  .object({
    kind: ArtifactKindSchema,
    label: z.string().trim().min(1).max(200),
    url: HttpUrlSchema,
    verified_at: IsoDateTimeSchema.optional(),
  })
  .strict();

/**
 * Schema for local `kb/<slug>/meta.json`.
 */
export const KbMetaSchema = z
  .object({
    slug: SlugSchema.optional(),
    type: KbEntryTypeSchema,
    title: z.string().trim().min(1).max(200),
    tags: z.array(TagSchema).default([]),
    brief: z.string().trim().min(1).max(1000),
    artifacts: z.array(ArtifactSchema).default([]),
    open_to: z.array(z.string().trim().min(1).max(200)).default([]),
    updated_at: IsoDateTimeSchema.optional(),
  })
  .strict();

/**
 * Schema for an entry in public `/index.json`.
 */
export const IndexEntrySchema = z
  .object({
    slug: SlugSchema,
    type: KbEntryTypeSchema,
    title: z.string().trim().min(1).max(200),
    tags: z.array(TagSchema),
    brief: z.string().trim().min(1).max(1000),
    artifacts: z.array(ArtifactSchema),
    open_to: z.array(z.string().trim().min(1).max(200)).default([]),
    l1_url: RelativePathSchema,
    l2_url: RelativePathSchema.optional(),
    l2_chapters: z.array(RelativePathSchema).default([]),
    l2_tokens_approx: z.number().int().nonnegative().optional(),
    updated_at: IsoDateTimeSchema,
  })
  .strict();

/**
 * Schema for public `/index.json` L0 catalog.
 */
export const IndexSchema = z
  .object({
    generated_at: IsoDateTimeSchema,
    entries: z.array(IndexEntrySchema),
  })
  .strict();

export type KbEntryType = z.infer<typeof KbEntryTypeSchema>;
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;
export type Artifact = z.infer<typeof ArtifactSchema>;
export type KbMeta = z.infer<typeof KbMetaSchema>;
export type IndexEntry = z.infer<typeof IndexEntrySchema>;
export type IndexDocument = z.infer<typeof IndexSchema>;
