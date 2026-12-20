import { homedir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { validateHttpsHosts } from "../isolation/egress-policy";

/** An absolute path, or one under the service user's home written as `~/…`. */
export const homePathSchema = z
  .string()
  .min(1)
  .transform((value) => (value === "~" || value.startsWith("~/") ? path.join(homedir(), value.slice(1)) : value))
  .refine((value) => value.startsWith("/"), "must be an absolute path or start with ~/");

/**
 * The lists every level of `settings` may carry (root, repository, native stage, harness entry, agent):
 * what a run may write, the read-only toolchain directories it sees, and the hosts it may reach on 443.
 * Each level adds to the levels above; the entries are checked like the deprecated names they replace.
 */
export const accessSettingsShape = {
  writableRoots: z.array(homePathSchema).optional(),
  toolchainPaths: z.array(z.string().min(1).refine((value) => path.isAbsolute(value), "must be an absolute path")).optional(),
  httpsHosts: z
    .array(z.string())
    .optional()
    .superRefine((hosts, context) => {
      for (const issue of validateHttpsHosts(hosts ?? [])) {
        context.addIssue({ code: "custom", message: issue.message.replace("agentEgress.httpsHosts", "httpsHosts") });
      }
    }),
};
