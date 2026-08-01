import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Put,
} from "@nestjs/common";
import { IsString, MaxLength } from "class-validator";
import { existsSync } from "node:fs";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadManifest } from "../../common/manifest";
import { repoRoot } from "../../common/env";

/**
 * Skills CRUD (#4). Skills are the instructional markdown fragments every agent must follow;
 * they live as files in `agents/skills/*.md` (version-controlled, read fresh by roleProfile on
 * each run, so an edit here changes the next agent run). This exposes them for view/add/edit.
 *
 * Security: the name is strictly validated (`[a-z0-9-]`, no separators/dots) so a request can
 * never escape the skills directory, and content is length-bounded.
 */
const SKILLS_DIR = join(repoRoot, "agents", "skills");
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_SKILL_CHARS = 50_000;

function safeName(name: string): string {
  if (!NAME_RE.test(name)) {
    throw new BadRequestException(`invalid skill name "${name}" (allowed: a-z, 0-9, -)`);
  }
  return name;
}

export class UpsertSkillDto {
  @IsString()
  @MaxLength(MAX_SKILL_CHARS)
  content!: string;
}

@Controller("api/skills")
export class SkillsController {
  /** Which roles use each skill, from the manifest (shared skills apply to every role). */
  private rolesBySkill(): Record<string, string[]> {
    const m = loadManifest();
    const shared = m.sharedSkills ?? [];
    const out: Record<string, string[]> = {};
    for (const s of shared) out[s] = ["(all roles)"];
    for (const [role, spec] of Object.entries(m.roles ?? {})) {
      for (const s of spec?.skills ?? []) {
        if (!out[s]) out[s] = [];
        if (!out[s].includes("(all roles)")) out[s].push(role);
      }
    }
    return out;
  }

  @Get()
  async list() {
    const roles = this.rolesBySkill();
    const files = existsSync(SKILLS_DIR) ? (await readdir(SKILLS_DIR)).filter((f) => f.endsWith(".md")) : [];
    return Promise.all(
      files.sort().map(async (f) => {
        const name = f.replace(/\.md$/, "");
        const bytes = (await stat(join(SKILLS_DIR, f))).size;
        return { name, bytes, roles: roles[name] ?? [] };
      }),
    );
  }

  @Get(":name")
  async get(@Param("name") name: string) {
    const file = join(SKILLS_DIR, `${safeName(name)}.md`);
    if (!existsSync(file)) throw new NotFoundException(`skill "${name}" not found`);
    return { name, content: await readFile(file, "utf8") };
  }

  /** Create or update a skill's markdown. Takes effect on the next agent run. */
  @Put(":name")
  async upsert(@Param("name") name: string, @Body() dto: UpsertSkillDto) {
    const file = join(SKILLS_DIR, `${safeName(name)}.md`);
    await writeFile(file, dto.content, "utf8");
    return { name, content: dto.content };
  }

  @Delete(":name")
  @HttpCode(204)
  async remove(@Param("name") name: string): Promise<void> {
    const file = join(SKILLS_DIR, `${safeName(name)}.md`);
    if (!existsSync(file)) throw new NotFoundException(`skill "${name}" not found`);
    await unlink(file);
  }
}
