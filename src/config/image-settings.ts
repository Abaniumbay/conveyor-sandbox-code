import { z } from "zod";

/**
 * The container image a sandboxed native script step runs in: the `settings.image` of the root, a
 * repository, a native stage or a `script.run` step. The most specific level that sets it wins as a whole.
 */
export const imageSettingsSchema = z
  .object({
    reference: z.string(),
    pull: z.enum(["missing", "always"]).default("missing"),
    platform: z.enum(["linux/amd64", "linux/arm64"]).optional(),
  })
  .strict();
export type ImageSettings = z.output<typeof imageSettingsSchema>;
