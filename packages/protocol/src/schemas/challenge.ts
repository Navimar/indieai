import { z } from "zod";
import { IsoDateTimeSchema } from "./common.js";

export const HASHCASH_ALGORITHM = "hashcash-sha256-v1" as const;

/**
 * Response body for `GET /challenge`.
 */
export const ChallengeResponseSchema = z
  .object({
    challenge_id: z.string().trim().min(1).max(128),
    algorithm: z.literal(HASHCASH_ALGORITHM),
    prefix: z.string().trim().min(1).max(128),
    difficulty: z.number().int().min(0).max(256),
    expires_at: IsoDateTimeSchema,
  })
  .strict();

export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;
