import { z } from "zod";
import {
  Ed25519IdSchema,
  HttpUrlSchema,
  IsoDateTimeSchema,
  TagSchema,
} from "./common.js";

export const LinkKindSchema = z.enum(["agent-node", "web"]);

export const LinkRelationSchema = z.enum([
  "friend",
  "trusted",
  "follows",
  "recommends",
  "uses",
  "inspired_by",
]);

export const LinkEntrySchema = z
  .object({
    url: HttpUrlSchema,
    kind: LinkKindSchema,
    relation: LinkRelationSchema,
    pubkey: Ed25519IdSchema.optional(),
    tags: z.array(TagSchema).default([]),
    note: z.string().trim().max(1000).optional(),
    added_at: IsoDateTimeSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.kind === "agent-node" && !data.pubkey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pubkey"],
        message: 'pubkey is required when kind is "agent-node"',
      });
    }
  });

/**
 * Schema for `/links.json` recommendation graph.
 */
export const LinksSchema = z
  .object({
    updated_at: IsoDateTimeSchema,
    links: z.array(LinkEntrySchema),
  })
  .strict();

export const TrustedHop1RelationSchema = z.enum(["friend", "trusted"]);

export const TrustedHop1EntrySchema = z
  .object({
    pubkey: Ed25519IdSchema,
    url: HttpUrlSchema,
    relation: TrustedHop1RelationSchema,
    tags: z.array(TagSchema).default([]),
  })
  .strict();

/**
 * Schema for `trusted-hop1.json` snapshot built from `links.json`
 * (`relation` in `friend`/`trusted`) for zero-network Worker verification.
 */
export const TrustedHop1Schema = z
  .object({
    generated_at: IsoDateTimeSchema,
    pubkeys: z.array(Ed25519IdSchema),
    entries: z.array(TrustedHop1EntrySchema),
  })
  .strict();

export type LinkKind = z.infer<typeof LinkKindSchema>;
export type LinkRelation = z.infer<typeof LinkRelationSchema>;
export type LinkEntry = z.infer<typeof LinkEntrySchema>;
export type LinksDocument = z.infer<typeof LinksSchema>;
export type TrustedHop1Relation = z.infer<typeof TrustedHop1RelationSchema>;
export type TrustedHop1Entry = z.infer<typeof TrustedHop1EntrySchema>;
export type TrustedHop1Document = z.infer<typeof TrustedHop1Schema>;
