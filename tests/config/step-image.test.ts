import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { accessSettingsShape } from "../../src/config/access-settings";
import { imageSettingsSchema } from "../../src/config/image-settings";
import { resolveStepAccess, resolveStepImage } from "../../src/config/run-access";
import { load, rejection, type Levels } from "./run-access-fixture";

const AT = { repositoryId: "repo", stageId: "implementation" };

/** The part of a compiled `script.run` `with` the resolvers read. */
const stepSchema = z
  .object({ sandbox: z.boolean().optional(), settings: z.object({ image: imageSettingsSchema.optional(), ...accessSettingsShape }).loose().optional() })
  .loose();

const step = (settings?: Record<string, unknown>, extra: Record<string, unknown> = {}, id?: string) => ({
  ...(id ? { id } : {}),
  task: "script.run",
  with: { script: "/opt/deploy.ts", recovery: "replay-safe", ...extra, ...(settings ? { settings } : {}) },
});

type Loaded = Awaited<ReturnType<typeof load>>;

/** The compiled `with` of the `script.run` action of one stage of one repository, read from the compiled plans. */
function stepOf(config: Loaded, repositoryId = "repo", stageId = "implementation", instance = 0) {
  const stage = config.plans.find((plan) => plan.repositoryId === repositoryId)?.stages.find((candidate) => candidate.id === stageId);
  const action = stage?.actions[instance];
  expect(action?.task).toBe("script.run");
  return stepSchema.parse(action?.with);
}

const img = (reference: string, more: Record<string, unknown> = {}) => ({ image: { reference, ...more } });

/** `levels` with `settings` written at one level; `repo` is the repository, `implementation` the stage. */
function at(level: "root" | "repository" | "stage" | "step", settings: Record<string, unknown>, extra: Record<string, unknown> = {}): Levels {
  switch (level) {
    case "root": return { root: settings, actions: [step(undefined, extra)] };
    case "repository": return { repositories: { repo: { settings } }, actions: [step(undefined, extra)] };
    case "stage": return { stages: { implementation: settings }, actions: [step(undefined, extra)] };
    case "step": return { actions: [step(settings, extra)] };
  }
}
const LEVELS = ["root", "repository", "stage", "step"] as const;
/** Where the loader reports an invalid `image` field at each level. */
const LOCATION = {
  root: (field: string) => `- settings.image.${field}:`,
  repository: (field: string) => `- repositories.repo.settings.image.${field}:`,
  stage: (field: string) => `- pipelines.repo.stages.0.settings.image.${field}:`,
  step: (field: string) => `pipelines.repo.stages[0].actions[0]: invalid with for script.run: settings.image.${field}:`,
};

async function resolve(levels: Levels, where = AT) {
  const config = await load(levels, { compile: true });
  return resolveStepImage(config, where, stepOf(config, where.repositoryId, where.stageId));
}

describe("the effective image of a script step", () => {
  test("AC-1.1: the step's image wins as a whole object", async () => {
    const image = await resolve({
      root: img("root:1", { pull: "always", platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1", { pull: "always", platform: "linux/arm64" }) } },
      stages: { implementation: img("stage:1", { pull: "always", platform: "linux/amd64" }) },
      actions: [step(img("step:1"))],
    });
    expect(image).toEqual({ reference: "step:1", pull: "missing" });
    expect(image && "platform" in image).toBe(false);
  });

  test("AC-1.2: a step image does not disturb the access unions", async () => {
    const config = await load({
      root: { ...img("root:1"), httpsHosts: ["root.example.com"] },
      actions: [step({ ...img("step:1", { pull: "always", platform: "linux/arm64" }), httpsHosts: ["step.example.com"] })],
    }, { compile: true });
    const withStep = stepOf(config);
    expect(resolveStepImage(config, AT, withStep)).toEqual({ reference: "step:1", pull: "always", platform: "linux/arm64" });
    expect(resolveStepAccess(config, AT, withStep.settings)).toEqual({
      writableRoots: [],
      toolchainPaths: [],
      httpsHosts: ["root.example.com", "step.example.com"],
    });
  });

  test("AC-2.1: the stage's image wins over repository and root when the step has none", async () => {
    const levels: Levels = {
      root: img("root:1", { platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1", { platform: "linux/arm64", pull: "always" }) } },
      stages: { implementation: img("stage:1") },
    };
    for (const action of [step({}), step()]) {
      const image = await resolve({ ...levels, actions: [action] });
      expect(image).toEqual({ reference: "stage:1", pull: "missing" });
      expect(image && "platform" in image).toBe(false);
    }
  });

  test("AC-2.2: a stage's image reaches only its own stage in its own repository", async () => {
    const config = await load({
      root: img("root:1"),
      repositories: { one: { settings: img("repo:1") }, two: {} },
      stagesOf: { one: { review: img("stage:1") } },
      actions: [step()],
    }, { compile: true });
    const resolveAt = (repositoryId: string, stageId: string) => resolveStepImage(config, { repositoryId, stageId }, stepOf(config, repositoryId, stageId));
    expect(resolveAt("one", "review")).toEqual({ reference: "stage:1", pull: "missing" });
    expect(resolveAt("one", "implementation")).toEqual({ reference: "repo:1", pull: "missing" });
    expect(resolveAt("two", "review")).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-3.1: the repository's image wins over the root's as a whole object", async () => {
    const image = await resolve({
      root: img("root:1", { pull: "always", platform: "linux/amd64" }),
      repositories: { repo: { settings: img("repo:1") } },
      actions: [step()],
    });
    expect(image).toEqual({ reference: "repo:1", pull: "missing" });
    expect(image && "platform" in image).toBe(false);
  });

  test("AC-3.2: one repository's image is not seen by another", async () => {
    const config = await load({ root: img("root:1"), repositories: { one: { settings: img("repo:1") }, two: {} }, actions: [step()] }, { compile: true });
    const resolveFor = (repositoryId: string) => resolveStepImage(config, { repositoryId, stageId: "implementation" }, stepOf(config, repositoryId));
    expect(resolveFor("one")).toEqual({ reference: "repo:1", pull: "missing" });
    expect(resolveFor("two")).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-4.1: a root-only image reaches every repository", async () => {
    const config = await load({ root: img("root:1", { pull: "always", platform: "linux/amd64" }), repositories: { one: {}, two: {} }, actions: [step()] }, { compile: true });
    for (const repositoryId of ["one", "two"]) {
      expect(resolveStepImage(config, { repositoryId, stageId: "implementation" }, stepOf(config, repositoryId))).toEqual({
        reference: "root:1",
        pull: "always",
        platform: "linux/amd64",
      });
    }
  });

  test("AC-4.2: the root image applies when repository or stage is absent or unknown", async () => {
    const config = await load({ root: img("root:1"), actions: [step()] }, { compile: true });
    expect(resolveStepImage(config, {}, stepOf(config))).toEqual({ reference: "root:1", pull: "missing" });
    expect(resolveStepImage(config, { repositoryId: "missing", stageId: "nope" }, stepOf(config))).toEqual({ reference: "root:1", pull: "missing" });
  });

  test("AC-5.1: no image anywhere yields undefined and access is unchanged", async () => {
    const config = await load({ root: { httpsHosts: ["root.example.com"] }, actions: [step({ httpsHosts: ["step.example.com"] })] }, { compile: true });
    const withStep = stepOf(config);
    expect(resolveStepImage(config, AT, withStep)).toBeUndefined();
    expect(resolveStepImage(config, {}, withStep)).toBeUndefined();
    expect(resolveStepImage(config, AT, undefined)).toBeUndefined();
    expect(resolveStepAccess(config, AT, withStep.settings)).toEqual({
      writableRoots: [],
      toolchainPaths: [],
      httpsHosts: ["root.example.com", "step.example.com"],
    });
  });

  test("AC-5.2: a platform given as undefined is not a key of the result", async () => {
    const config = await load({ root: img("root:1"), actions: [step()] }, { compile: true });
    const image = resolveStepImage(config, AT, { settings: { image: { reference: "x:1", platform: undefined } } });
    expect(image).toEqual({ reference: "x:1", pull: "missing" });
    expect(image && "platform" in image).toBe(false);
  });

  test("AC-6.1: a sandbox:false step has no image whichever level sets one", async () => {
    for (const level of LEVELS) {
      const config = await load(at(level, img("x:1"), { sandbox: false }), { compile: true });
      expect(stepOf(config).sandbox).toBe(false);
      expect(resolveStepImage(config, AT, stepOf(config))).toBeUndefined();
    }
    const all = await load({
      root: img("x:1"), repositories: { repo: { settings: img("x:1") } }, stages: { implementation: img("x:1") },
      actions: [step(img("x:1"), { sandbox: false })],
    }, { compile: true });
    expect(resolveStepImage(all, AT, stepOf(all))).toBeUndefined();
  });

  test("AC-6.2: sandbox omitted and sandbox:true both keep the image", async () => {
    const config = await load({ root: img("root:1"), actions: [step(undefined, {}, "plain"), step(undefined, { sandbox: true }, "boxed")] }, { compile: true });
    expect(stepOf(config, "repo", "implementation", 1).sandbox).toBe(true);
    for (const instance of [0, 1]) {
      expect(resolveStepImage(config, AT, stepOf(config, "repo", "implementation", instance))).toEqual({ reference: "root:1", pull: "missing" });
    }
  });
});

describe("settings.image validation", () => {
  test("AC-7.1: a pull other than missing/always is rejected at every level", async () => {
    for (const level of LEVELS) {
      for (const pull of ["never", "Always", ""]) {
        expect(await rejection(at(level, img("x:1", { pull })), { compile: true })).toContain(LOCATION[level]("pull"));
      }
    }
  });

  test("AC-7.2: both pull values load at every level; pull defaults to missing", async () => {
    for (const level of LEVELS) {
      for (const [pull, expected] of [["always", "always"], ["missing", "missing"], [undefined, "missing"]] as const) {
        expect(await resolve(at(level, img("x:1", pull ? { pull } : {})))).toEqual({ reference: "x:1", pull: expected });
      }
    }
  });

  test("AC-7.3: an unknown key or a missing reference is rejected at every level", async () => {
    for (const level of LEVELS) {
      const unknown = await rejection(at(level, img("x:1", { extra: true })), { compile: true });
      expect(unknown).toContain("extra");
      expect(unknown).toContain(LOCATION[level]("").replace(/\.:$/, ""));
      expect(await rejection(at(level, { image: { pull: "always" } }), { compile: true })).toContain(LOCATION[level]("reference"));
    }
  });

  test("AC-8.1: a platform other than linux/amd64 or linux/arm64 is rejected at every level", async () => {
    for (const level of LEVELS) {
      for (const platform of ["linux/arm", "windows/amd64", "amd64"]) {
        expect(await rejection(at(level, img("x:1", { platform })), { compile: true })).toContain(LOCATION[level]("platform"));
      }
    }
  });

  test("AC-8.2: both platforms load at every level; an absent platform stays absent", async () => {
    for (const level of LEVELS) {
      for (const platform of ["linux/amd64", "linux/arm64"] as const) {
        expect(await resolve(at(level, img("x:1", { platform })))).toEqual({ reference: "x:1", pull: "missing", platform });
      }
      const none = await resolve(at(level, img("x:1")));
      expect(none).toEqual({ reference: "x:1", pull: "missing" });
      expect(none && "platform" in none).toBe(false);
    }
  });
});
