import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from "class-validator";
import { AgentRole } from "../../entities/enums";

/** Skill slug — the same shape the shared library enforces on its file names. */
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const MAX_SKILL_CHARS = 50_000;

/**
 * One skill bound to a project. `library` carries only a name (the markdown stays in
 * `agents/skills/`); `custom` carries its own markdown, written or uploaded for this
 * project. `roles` empty = every role.
 */
export class ProjectSkillDto {
  @IsString()
  @Matches(SKILL_NAME_RE, { message: "skill name may contain a-z, 0-9 and - only" })
  name!: string;

  @IsIn(["library", "custom"])
  source!: "library" | "custom";

  /** Required for `custom`, ignored for `library` (checked in the controller). */
  @IsOptional()
  @IsString()
  @MaxLength(MAX_SKILL_CHARS)
  content?: string;

  @IsOptional()
  @IsArray()
  @IsIn(Object.values(AgentRole), { each: true })
  roles?: AgentRole[];
}

/** Spec intake. The TZ length is bounded — an unbounded spec is runaway agent cost
 *  (see agents/skills/security.md §6). */
export class CreateProjectDto {
  @IsString()
  @MaxLength(200)
  name!: string;

  @IsString()
  @MaxLength(50_000)
  spec!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  budgetUsd?: number;

  /**
   * Brownfield: absolute path of an EXISTING git repository to build this change into.
   * It must be a clean repo on a branch; work still happens in worktrees and only a
   * green gate merges. Omit for a fresh repo bootstrapped in `workspace/`.
   */
  @IsOptional()
  @IsString()
  @MaxLength(4_000)
  repoDir?: string;

  /**
   * The skills this project's agents must follow, on top of their role's. Picked from the
   * shared library and/or written for this project. Optional on the wire so the Telegram
   * intake and the API stay usable without them; the board always asks.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(32)
  @ValidateNested({ each: true })
  @Type(() => ProjectSkillDto)
  skills?: ProjectSkillDto[];
}

/** Replace a project's whole skill set. */
export class SetProjectSkillsDto {
  @IsArray()
  @ArrayMaxSize(32)
  @ValidateNested({ each: true })
  @Type(() => ProjectSkillDto)
  skills!: ProjectSkillDto[];
}
