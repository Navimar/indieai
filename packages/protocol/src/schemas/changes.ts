import { z } from "zod";
import { IsoDateTimeSchema, SlugSchema } from "./common.js";

export const ChangeTypeSchema = z.enum([
  "artifact_release",
  "section_added",
  "section_updated",
  "section_removed",
  "note_added",
  "meta_updated",
  "other",
]);

/**
 * Single record in `changelog.jsonl` and `/changes.json`.
 */
export const ChangeEntrySchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    timestamp: IsoDateTimeSchema,
    slug: SlugSchema,
    change_type: ChangeTypeSchema,
    summary: z.string().trim().min(1).max(1000),
    artifact_version: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

/**
 * Schema for public `/changes.json`.
 */
export const ChangesSchema = z
  .object({
    cursor: z.string().trim().min(1).max(128).nullable(),
    changes: z.array(ChangeEntrySchema),
  })
  .strict();

export type ChangeType = z.infer<typeof ChangeTypeSchema>;
export type ChangeEntry = z.infer<typeof ChangeEntrySchema>;
export type ChangesDocument = z.infer<typeof ChangesSchema>;

/**
 * Parse and validate an append-only `changelog.jsonl` string.
 * Blank lines are ignored; invalid JSON or schema errors include the 1-based line number.
 */
export function parseChangelogJsonl(content: string): ChangeEntry[] {
  const entries: ChangeEntry[] = [];
  const lines = content.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]?.trim() ?? "";
    if (raw.length === 0) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid JSON in changelog.jsonl at line ${i + 1}: ${reason}`);
    }

    const result = ChangeEntrySchema.safeParse(parsed);
    if (!result.success) {
      throw new Error(
        `Invalid changelog entry at line ${i + 1}: ${result.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; ")}`,
      );
    }

    entries.push(result.data);
  }

  return entries;
}

/**
 * Validate and serialize a single entry for appending to `changelog.jsonl`.
 */
export function serializeChangelogEntry(entry: ChangeEntry): string {
  const validated = ChangeEntrySchema.parse(entry);
  return JSON.stringify(validated);
}
