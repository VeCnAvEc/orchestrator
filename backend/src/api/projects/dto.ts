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
}
