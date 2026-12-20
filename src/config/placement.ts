import { z } from "zod";

const labelSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/, "must be 1 to 63 lower-case letters, digits, '.', '_' or '-', starting with a letter or digit");

/** The labels of a worker, or those a step asks for. */
export const workerLabelsSchema = z.array(labelSchema).max(50);

/**
 * Where a native script step runs: on this host (`local`), on a worker (`remote`), or on a worker when one is free and
 * on this host otherwise (`prefer-remote`). The long form names labels the worker must have. The most specific level
 * that sets it wins as a whole.
 */
export const placementSchema = z.union([
  z.enum(["local", "remote", "prefer-remote"]),
  z.object({ where: z.enum(["remote", "prefer-remote"]), labels: workerLabelsSchema.min(1) }).strict(),
]);
export type PlacementSetting = z.output<typeof placementSchema>;

export interface Placement {
  where: "local" | "remote" | "prefer-remote";
  /** The labels the worker must have, all of them. */
  labels: readonly string[];
}

export const placementOf = (setting: PlacementSetting | undefined): Placement =>
  typeof setting === "object" ? setting : { where: setting ?? "local", labels: [] };
