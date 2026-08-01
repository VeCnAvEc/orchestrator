import { describe, expect, it } from "vitest";
import { loadManifest, roleProfile } from "../src/common/manifest";
import { AgentRole } from "../src/entities/enums";

/**
 * The agent roster is data, and `power` is the model router. These are its contracts:
 * a task's complexity picks the model within a role (#12), an experimental model always
 * has somewhere to fall back to (#13), and the designer role is wired end to end.
 */

describe("model routing by complexity tier", () => {
  it("runs a trivial backend task on a cheaper model than a very complex one", () => {
    const trivial = roleProfile(AgentRole.Backend, { complexity: 1 });
    const heavy = roleProfile(AgentRole.Backend, { complexity: 6 });
    expect(trivial.model).toBe("haiku");
    expect(heavy.model).toBe("opus");
    expect(trivial.model).not.toBe(heavy.model);
  });

  it("falls back to the role's default model when no tier is known", () => {
    expect(roleProfile(AgentRole.Backend).model).toBe("sonnet");
    expect(roleProfile(AgentRole.Frontend).model).toBe("sonnet");
  });

  it("never downgrades the roles where judgment is the whole job", () => {
    // security and the planner are deliberately NOT tiered — an easy-looking task must
    // not quietly get a weaker auditor.
    for (const role of [AgentRole.Security, AgentRole.Planner]) {
      const spec = loadManifest().roles[role];
      expect(spec.power.modelByTier).toBeUndefined();
      expect(roleProfile(role, { complexity: 1 }).model).toBe(roleProfile(role, { complexity: 6 }).model);
    }
  });

  it("keeps the tier budgets independent of the model choice", () => {
    // The money/turn caps come from the complexity tier at the call site, not from here.
    const a = roleProfile(AgentRole.Backend, { complexity: 1 });
    const b = roleProfile(AgentRole.Backend, { complexity: 6 });
    expect(a.budgets.maxUsdPerTask).toBe(b.budgets.maxUsdPerTask);
  });
});

describe("experimental models always have a way back", () => {
  it("gives every role on fable a fallback", () => {
    const manifest = loadManifest();
    for (const [name, spec] of Object.entries(manifest.roles)) {
      if (spec.power.model?.includes("fable")) {
        expect(spec.power.fallbackModel, `${name} is on fable with no fallback`).toBeTruthy();
        expect(spec.power.fallbackModel).not.toBe(spec.power.model);
      }
    }
  });

  it("swaps the model only when the caller asks for the fallback", () => {
    const primary = roleProfile(AgentRole.Security);
    const fallback = roleProfile(AgentRole.Security, { useFallback: true });
    expect(primary.fallbackModel).toBe("opus");
    expect(primary.model).not.toBe(fallback.model);
    expect(fallback.model).toBe("opus");
  });

  it("reports no fallback for a role that has none", () => {
    expect(roleProfile(AgentRole.Backend).fallbackModel).toBeNull();
    expect(roleProfile(AgentRole.Backend, { useFallback: true }).model).toBe("sonnet");
  });
});

describe("the designer role", () => {
  it("is a first-class role with its own prompt, skill and write scope", () => {
    const profile = roleProfile(AgentRole.Designer);
    expect(profile.writeScope).toBe("frontend/**");
    expect(profile.tools).toContain("Edit");
    // The role prompt and the design skill both land in the system prompt.
    expect(profile.systemPrompt).toContain("Role: Designer");
    expect(profile.systemPrompt).toContain("Tokens first");
    // Shared skills still apply to it like any other role.
    expect(profile.systemPrompt.toLowerCase()).toContain("worktree");
  });

  it("is deliberately not tiered down — cheap models are what made the UI weak", () => {
    expect(loadManifest().roles[AgentRole.Designer].power.modelByTier).toBeUndefined();
    expect(roleProfile(AgentRole.Designer, { complexity: 1 }).model).toContain("fable");
  });
});
