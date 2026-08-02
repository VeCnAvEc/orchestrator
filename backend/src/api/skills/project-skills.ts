import { existsSync } from "node:fs";
import { join } from "node:path";
import { librarySkillContent, ResolvedSkill } from "../../common/manifest";
import { repoRoot } from "../../common/env";
import { AgentRole } from "../../entities/enums";
import { ProjectSkillView } from "../store/types";

export const SKILLS_DIR = join(repoRoot, "agents", "skills");

/** Names in the shared library right now (`agents/skills/*.md`). */
export function libraryHas(name: string): boolean {
  return existsSync(join(SKILLS_DIR, `${name}.md`));
}

/**
 * The project's skills that apply to ONE role, reduced to markdown.
 *
 * `roles: []` means every role — a project-wide instruction. A `library` skill is read
 * from disk at this moment, so editing it on the Skills page reaches the next run of
 * every project using it; a `custom` skill carries its own text and belongs to this
 * project alone.
 */
export function projectSkillsFor(skills: ProjectSkillView[], role: AgentRole): ResolvedSkill[] {
  return skills
    .filter((s) => s.roles.length === 0 || s.roles.includes(role))
    .map((s) => ({
      name: s.name,
      content: s.source === "custom" ? (s.content ?? "") : librarySkillContent(s.name),
    }))
    .filter((s) => s.content.trim().length > 0);
}
