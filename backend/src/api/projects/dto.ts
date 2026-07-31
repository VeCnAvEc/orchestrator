import { IsNumber, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";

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
}
