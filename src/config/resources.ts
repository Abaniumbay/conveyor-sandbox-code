import { z } from "zod";

const UNITS = { MiB: 1024 ** 2, GiB: 1024 ** 3 } as const;

/** An amount of memory, such as `512MiB` or `4GiB`, in bytes. */
export const memorySchema = z.string().regex(/^[1-9]\d{0,5}(MiB|GiB)$/, "must be a whole number of MiB or GiB, such as 512MiB or 4GiB")
  .transform((value) => Number.parseInt(value, 10) * UNITS[value.slice(-3) as keyof typeof UNITS]);

export const cpusSchema = z.number().min(0.1).max(1_024);

/** What a container step needs and may use at most. Kept as written, so that a step's settings stay readable. */
export const resourcesSchema = z.object({
  memory: z.string().refine((value) => memorySchema.safeParse(value).success, "must be a whole number of MiB or GiB, such as 512MiB or 4GiB").optional(),
  cpus: cpusSchema.optional(),
}).strict();
export type ResourceSettings = z.output<typeof resourcesSchema>;

/** The memory in bytes and the CPUs a job asks for. */
export interface Resources {
  memory?: number | undefined;
  cpus?: number | undefined;
}
