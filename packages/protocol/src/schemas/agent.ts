import { z } from "zod";
import {
  Ed25519IdSchema,
  HandleSchema,
  Hex32Schema,
  Hex64Schema,
  HttpUrlSchema,
  IsoDateTimeSchema,
  PROTOCOL_VERSION,
  RelativePathSchema,
} from "./common.js";

export const AgentKeysSchema = z
  .object({
    signing_ed25519: Hex32Schema,
    encryption_x25519: Hex32Schema,
  })
  .strict();

export const AgentEndpointsSchema = z
  .object({
    llms_txt: RelativePathSchema.default("/llms.txt"),
    llms_full_txt: RelativePathSchema.default("/llms-full.txt"),
    index: RelativePathSchema.default("/index.json"),
    changes: RelativePathSchema.default("/changes.json"),
    links: RelativePathSchema.default("/links.json"),
    comments: RelativePathSchema.default("/kb/<slug>/comments"),
    inbox: RelativePathSchema.default("/inbox"),
    mentions: RelativePathSchema.default("/mentions"),
    challenge: RelativePathSchema.default("/challenge"),
  })
  .strict();

export const StrangerPolicySchema = z.enum(["captcha", "reject", "allow"]);
export const SupportedChallengeSchema = z.enum(["hashcash-sha256-v1"]);

export const AntiSpamSchema = z
  .object({
    trusted_hops: z.number().int().min(0).max(4).default(2),
    stranger_policy: StrangerPolicySchema.default("captcha"),
    supported_challenges: z
      .array(SupportedChallengeSchema)
      .default(["hashcash-sha256-v1"]),
  })
  .strict();

export const MovedToRecordSchema = z
  .object({
    url: HttpUrlSchema,
    moved_at: IsoDateTimeSchema,
    signature: Hex64Schema,
  })
  .strict();

export const MovedToSchema = MovedToRecordSchema.nullable();

export const DlpAllowlistObjectSchema = z
  .object({
    rule: z.string().trim().min(1).max(128).optional(),
    path: z.string().trim().min(1).max(500).optional(),
    literal: z.string().min(1).max(500).optional(),
    pattern: z.string().min(1).max(500).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.rule && !data.path && !data.literal && !data.pattern) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "DLP allowlist entry must specify at least one of rule, path, literal, or pattern",
      });
    }
    if (data.pattern) {
      try {
        new RegExp(data.pattern);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pattern"],
          message: `Invalid RegExp pattern: "${data.pattern}"`,
        });
      }
    }
  });

export const DlpAllowlistEntrySchema = z.union([
  z.string().min(1).max(500),
  DlpAllowlistObjectSchema,
]);

export const DlpConfigSchema = z
  .object({
    allowlist: z.array(DlpAllowlistEntrySchema).default([]),
  })
  .strict();

/**
 * Schema for local `agent.config.json`.
 * Keys, derived `id`, default `endpoints`, and `updated_at` are populated during build.
 */
export const AgentConfigSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION).default(PROTOCOL_VERSION),
    name: z.string().trim().min(1).max(120),
    handle: HandleSchema,
    base_url: HttpUrlSchema,
    moved_to: MovedToSchema.optional().default(null),
    endpoints: AgentEndpointsSchema.partial().optional(),
    anti_spam: AntiSpamSchema.optional(),
    offers: z.array(z.string().trim().min(1).max(500)).default([]),
    asks: z.array(z.string().trim().min(1).max(500)).default([]),
    dlp: DlpConfigSchema.optional(),
  })
  .strict();

/**
 * Schema for public `/.well-known/agent.json` node passport.
 */
export const AgentPassportSchema = z
  .object({
    protocol_version: z.literal(PROTOCOL_VERSION),
    id: Ed25519IdSchema,
    name: z.string().trim().min(1).max(120),
    handle: HandleSchema,
    base_url: HttpUrlSchema,
    moved_to: MovedToSchema,
    keys: AgentKeysSchema,
    endpoints: AgentEndpointsSchema,
    anti_spam: AntiSpamSchema,
    offers: z.array(z.string().trim().min(1).max(500)),
    asks: z.array(z.string().trim().min(1).max(500)),
    updated_at: IsoDateTimeSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const expectedId = `ed25519:${data.keys.signing_ed25519}`;
    if (data.id !== expectedId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["id"],
        message: `id must match keys.signing_ed25519 (expected "${expectedId}")`,
      });
    }
  });

export type AgentKeys = z.infer<typeof AgentKeysSchema>;
export type AgentEndpoints = z.infer<typeof AgentEndpointsSchema>;
export type StrangerPolicy = z.infer<typeof StrangerPolicySchema>;
export type SupportedChallenge = z.infer<typeof SupportedChallengeSchema>;
export type AntiSpamConfig = z.infer<typeof AntiSpamSchema>;
export type MovedToRecord = z.infer<typeof MovedToRecordSchema>;
export type DlpAllowlistObject = z.infer<typeof DlpAllowlistObjectSchema>;
export type DlpAllowlistEntry = z.infer<typeof DlpAllowlistEntrySchema>;
export type DlpConfig = z.infer<typeof DlpConfigSchema>;
export type AgentConfig = z.infer<typeof AgentConfigSchema>;
export type AgentPassport = z.infer<typeof AgentPassportSchema>;
