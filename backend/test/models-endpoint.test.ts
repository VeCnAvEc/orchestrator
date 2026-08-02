import { describe, expect, it } from "vitest";
import { ModelsController } from "../src/api/models/models.controller";
import { loadConfig } from "../src/common/env";
import { loadManifest, resolveModel, roleProfile } from "../src/common/manifest";
import { MAX_COMPLEXITY, MIN_COMPLEXITY } from "../src/engine/complexity";
import { AgentRole } from "../src/entities/enums";

/**
 * `GET /api/models` is what the board puts on a card that has not run yet: "this task
 * WILL run on X". A promise the dispatcher then breaks would be worse than no label at
 * all, so the contract under test is that the endpoint and the dispatcher resolve the
 * model through the same function, for every role at every tier.
 */
describe("the model routing read model", () => {
  const routing = new ModelsController().routing();

  it("answers for every role in the manifest", () => {
    expect(Object.keys(routing.roles).sort()).toEqual(Object.keys(loadManifest().roles).sort());
    expect(routing.defaultModel).toBe(loadConfig().defaultModel);
  });

  it("promises exactly what the dispatcher would run", () => {
    for (const role of Object.keys(routing.roles)) {
      for (let tier = MIN_COMPLEXITY; tier <= MAX_COMPLEXITY; tier++) {
        // roleProfile() is the path a real attempt takes.
        const dispatched = roleProfile(role as AgentRole, {
          complexity: tier,
          defaultModel: routing.defaultModel,
        });
        expect(routing.roles[role].byTier[String(tier)], `${role} @ tier ${tier}`).toBe(dispatched.model);
      }
      expect(routing.roles[role].fallbackModel).toBe(resolveModel(role).fallbackModel);
    }
  });

  it("shows the tier actually moving a role between models", () => {
    const backend = routing.roles.backend.byTier;
    expect(backend["1"]).toBe("haiku");
    expect(backend["6"]).toBe("opus");
  });

  it("keeps a role with no tiering on one model", () => {
    const designer = routing.roles.designer;
    expect(new Set(Object.values(designer.byTier)).size).toBe(1);
    expect(designer.model).toContain("fable");
    expect(designer.fallbackModel).toBeTruthy();
  });
});
