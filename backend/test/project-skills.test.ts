import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectSkillsFor } from "../src/api/skills/project-skills";
import { StoreService } from "../src/api/store/store.service";
import { ProjectSkillView } from "../src/api/store/types";
import { librarySkillContent, roleProfile } from "../src/common/manifest";
import { AgentRole } from "../src/entities/enums";

/**
 * Per-project skills: a project teaches its agents its own conventions on top of what
 * their role already carries. The contracts under test are the ones an operator would
 * be burned by if they broke — the skill actually reaches the prompt, it reaches only
 * the roles it was given to, and it can never remove what the role is bound by.
 */

const skill = (over: Partial<ProjectSkillView>): ProjectSkillView => ({
  id: "s1",
  projectId: "p1",
  name: "our-api-style",
  source: "custom",
  content: "Always version the API under /api/v1.",
  roles: [],
  createdAt: new Date(0).toISOString(),
  ...over,
});

describe("which project skills a role gets", () => {
  it("gives a skill with no roles to every role", () => {
    const s = [skill({})];
    for (const role of Object.values(AgentRole)) {
      expect(projectSkillsFor(s, role).map((x) => x.name)).toEqual(["our-api-style"]);
    }
  });

  it("gives a role-scoped skill only to those roles", () => {
    const s = [skill({ roles: [AgentRole.Backend, AgentRole.Qa] })];
    expect(projectSkillsFor(s, AgentRole.Backend)).toHaveLength(1);
    expect(projectSkillsFor(s, AgentRole.Qa)).toHaveLength(1);
    expect(projectSkillsFor(s, AgentRole.Frontend)).toHaveLength(0);
    expect(projectSkillsFor(s, AgentRole.Planner)).toHaveLength(0);
  });

  it("reads a library skill from the shared library, not from the row", () => {
    // `content` is deliberately wrong here: for a library skill the file is the truth.
    const s = [skill({ name: "security", source: "library", content: "ignored" })];
    const resolved = projectSkillsFor(s, AgentRole.Backend);
    expect(resolved).toHaveLength(1);
    expect(resolved[0].content).toBe(librarySkillContent("security"));
    expect(resolved[0].content).not.toBe("ignored");
  });

  it("drops a skill whose text is gone instead of injecting an empty block", () => {
    expect(projectSkillsFor([skill({ name: "deleted-skill", source: "library" })], AgentRole.Backend)).toEqual([]);
    expect(projectSkillsFor([skill({ content: "   " })], AgentRole.Backend)).toEqual([]);
  });
});

describe("project skills in the system prompt", () => {
  it("adds to the role's skills — it cannot take them away", () => {
    const bare = roleProfile(AgentRole.Backend);
    const withSkill = roleProfile(AgentRole.Backend, {
      projectSkills: [{ name: "our-api-style", content: "Always version the API under /api/v1." }],
    });

    // Everything the role was bound by is still there, verbatim.
    expect(withSkill.systemPrompt.startsWith(bare.systemPrompt)).toBe(true);
    expect(withSkill.systemPrompt).toContain("Always version the API under /api/v1.");
    // …and it is labelled as the project's, not smuggled in among the role's own.
    expect(withSkill.systemPrompt).toMatch(/## Project skills \(this project only/);
    expect(withSkill.systemPrompt).toContain("### our-api-style");
  });

  it("leaves the prompt untouched when a project has no skills", () => {
    expect(roleProfile(AgentRole.Qa, { projectSkills: [] }).systemPrompt).toBe(
      roleProfile(AgentRole.Qa).systemPrompt,
    );
  });

  /**
   * Picking a library skill the role already carries is the easy mistake to make in the
   * picker, and it is not free: the same markdown would ride in the prompt twice, on every
   * run of every such task. `blockchain.md` alone is ~8kb.
   */
  it("does not send the same skill twice when the role already carries it", () => {
    // The manifest gives `blockchain` to the backend role.
    const body = librarySkillContent("blockchain");
    expect(body.length).toBeGreaterThan(0);

    const bare = roleProfile(AgentRole.Backend);
    const picked = roleProfile(AgentRole.Backend, {
      projectSkills: [{ name: "blockchain", content: body }],
    });

    expect(picked.systemPrompt).toBe(bare.systemPrompt);
    const occurrences = picked.systemPrompt.split(body).length - 1;
    expect(occurrences).toBe(1);
  });

  it("still reaches a role the manifest left out", () => {
    // The planner is not given `blockchain` by the manifest — this is the case the picker
    // exists for, and it must survive the dedup.
    const body = librarySkillContent("blockchain");
    const planner = roleProfile(AgentRole.Planner, {
      projectSkills: [{ name: "blockchain", content: body }],
    });
    expect(planner.systemPrompt).toContain(body);
    expect(planner.systemPrompt).toMatch(/## Project skills \(this project only/);
  });

  it("keeps a project's own skill that merely shares a name with a library one", () => {
    // Same name, different material: dedup is by content, so the project's text survives.
    const mine = roleProfile(AgentRole.Backend, {
      projectSkills: [{ name: "blockchain", content: "On this project, chain I/O lives in TypeScript." }],
    });
    expect(mine.systemPrompt).toContain("On this project, chain I/O lives in TypeScript.");
    expect(mine.systemPrompt).toContain(librarySkillContent("blockchain"));
  });
});

describe("the store keeps a project's skills", () => {
  it("replaces the set rather than merging into it", async () => {
    const store = new StoreService();
    const p = await store.createProject("skills", "spec", 1_000_000);

    await store.setProjectSkills(p.id, [
      { name: "security", source: "library", content: null, roles: [] },
      { name: "our-api-style", source: "custom", content: "v1 please", roles: [AgentRole.Backend] },
    ]);
    expect((await store.listProjectSkills(p.id)).map((s) => s.name)).toEqual(["security", "our-api-style"]);

    // A skill dropped in the picker is gone after the save, not merged back in.
    await store.setProjectSkills(p.id, [{ name: "security", source: "library", content: null, roles: [] }]);
    expect((await store.listProjectSkills(p.id)).map((s) => s.name)).toEqual(["security"]);

    await store.deleteProject(p.id);
    expect(await store.listProjectSkills(p.id)).toEqual([]);
  });
});

/**
 * The Skills page promises "edits apply to the next agent run". A cache that never looked
 * at the file again quietly broke that promise for a daemon that had been up a while.
 */
describe("editing a skill file reaches the next run", () => {
  const dir = mkdtempSync(join(tmpdir(), "bos-skills-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("re-reads a skill after it changes on disk", () => {
    mkdirSync(join(dir, "skills"), { recursive: true });
    const file = join(dir, "skills", "house-style.md");

    writeFileSync(file, "First rule.", "utf8");
    expect(librarySkillContent("house-style", dir)).toBe("First rule.");

    writeFileSync(file, "Second rule.", "utf8");
    // Some filesystems have coarse mtime granularity; make the change unambiguous.
    const later = new Date(Date.now() + 2000);
    utimesSync(file, later, later);
    expect(librarySkillContent("house-style", dir)).toBe("Second rule.");
  });
});
