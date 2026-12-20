import { z } from "zod";

/**
 * The package cache of a repository's containerized script steps: `settings.packageCache` of a repository.
 * The repository's own named volume is mounted writable at `target`; the repository points its tools there.
 */
export const packageCacheSettingsSchema = z
  .object({
    target: z.string().refine((value) => value.startsWith("/"), "must be an absolute path in the container"),
  })
  .strict();
export type PackageCacheSettings = z.output<typeof packageCacheSettingsSchema>;
