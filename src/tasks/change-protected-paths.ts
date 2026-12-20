// `change.protectedPathsApproved`: an opt-in exit-gate check that holds a change for a person's
// approval of its current head when the head changes a path the repository protects. It only reads the
// code host's changed-path inventory; the executor parks the gate for the approval receipt.

import { z } from "zod";

import type { CodeHost } from "../codehost/types";
import { defineGroup, fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition } from "./contract";
import type { TaskDeps } from "./deps";

/** What the check uses: the repository's address and the code host's changed-path inventory. */
export type ProtectedPathsDeps = Pick<TaskDeps, "repository" | "issueId"> & {
  codeHost?: Pick<CodeHost, "listChangedPaths"> | null;
};

const NO_CHANGE = "No change request exists yet";

const pattern = z.string()
  .refine((value) => value.trim() !== "", "a pattern must not be blank")
  .refine((value) => !value.startsWith("/"), "a pattern is relative to the repository root and must not start with /")
  .refine((value) => !value.split("/").includes(".."), "a pattern must not contain a .. segment");

const config = z.object({ paths: z.array(pattern).min(1, "list at least one pattern") }).strict();

const protectedPathsApproved: TaskDefinition<z.output<typeof config>, unknown, ProtectedPathsDeps> = {
  name: "change.protectedPathsApproved",
  kind: "check",
  description: "Passes when no path changed by the current change head matches `with.paths` (glob patterns relative to the repository root; both sides of a rename and deleted paths count). When one does, the gate waits for a superuser to approve that head on the board; an approval covers only the head it was given for and a new head is checked again. An inventory the code host cannot verify as complete for the head is an infrastructure problem and is retried. Opt-in: place it in the exit gate of the review stage.",
  observesExternal: true,
  reads: ["change"],
  writes: [],
  invalidates: [],
  config,
  async run({ context, config: { paths }, deps }: TaskArgs<z.output<typeof config>, unknown, ProtectedPathsDeps>) {
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    if (!deps.codeHost) throw new Error(`no code host configured for ${deps.issueId}`);
    const inventory = await deps.codeHost.listChangedPaths({
      address: deps.repository.address, id: change.ref.id, expectedHeadSha: change.headSha,
    }).catch((error: unknown) => {
      if (error instanceof InfrastructureError) throw error;
      throw new InfrastructureError(`The changed paths of ${change.headSha} could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    });
    if (!inventory.available) {
      throw new InfrastructureError(`The complete changed paths of ${change.headSha} are unavailable (${inventory.reason})`);
    }
    const globs = paths.map((candidate) => new Bun.Glob(candidate));
    const matched = [...new Set(inventory.paths.filter((changed) => globs.some((glob) => glob.match(changed))))];
    if (matched.length === 0) return pass();
    return pending(
      `Protected paths changed at ${change.headSha}; waiting for approval: ${matched.join(", ")}`,
      { approval: { headSha: change.headSha } },
    );
  },
};

export const protectedPathsGroup = defineGroup<ProtectedPathsDeps>("change", [protectedPathsApproved]);
