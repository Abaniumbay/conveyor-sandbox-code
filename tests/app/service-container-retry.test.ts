import { describe, expect, test } from "bun:test";

import { ContainerSetupError } from "../../src/isolation/agent-container";
import { deliveryWorld } from "../support/delivery-world";

// AC-6.2: a container that cannot start is an infrastructure error, and the executor retries it under settings.retries.
describe("a container that cannot start is retried by the executor", () => {
  test("AC-6.2: the run is retried with a backoff, then the item stops with the recorded infrastructure reason", async () => {
    const world = await deliveryWorld({ agentFailure: new ContainerSetupError("the docker container for the harness could not start (exit 125): cannot start") });
    try {
      const attempts = world.config.settings.retries.infrastructureAttempts;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        await world.step();
        expect(world.store.getIssue("issue")!.warning).toContain("will retry");
        expect(world.labelWrites).toEqual([]);
        world.store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
      }
      expect(world.agentRuns).toHaveLength(attempts);
      await world.step();
      expect(world.labelWrites.at(-1)).toContain("conveyor:error");
      expect(world.store.listConversationMessages("issue").at(-1)!.message).toContain("could not start (exit 125): cannot start");
    } finally {
      await world.close();
    }
  });
});
