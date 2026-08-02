import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
} from "@nestjs/common";
import { IsBoolean, IsNumber, IsOptional, Max, Min } from "class-validator";
import { OrchestratorService } from "../orchestrator/orchestrator.service";
import { RepoAdoptionError } from "../orchestrator/workspace";
import { libraryHas } from "../skills/project-skills";
import { IStore, NewProjectSkill, STORE } from "../store/store.interface";
import { ProjectView } from "../store/types";
import { CreateProjectDto, ProjectSkillDto, SetProjectSkillsDto } from "./dto";
import { computeStats } from "./stats";

/** What a human may change about a running project. Today: how far agents may act. */
export class UpdateProjectPolicyDto {
  @IsOptional()
  @IsBoolean()
  allowPush?: boolean;

  /** Raise (or lower) the project's money budget on the fly, in USD. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10_000)
  budgetUsd?: number;
}

/** Reviving work costs money, so the extra allowance is explicit and bounded. */
export class RetryDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  moreUsd?: number;
}

@Controller("api/projects")
export class ProjectsController {
  constructor(
    @Inject(STORE) private readonly store: IStore,
    private readonly orchestrator: OrchestratorService,
  ) {}

  /**
   * Turn the submitted skills into rows, rejecting what could not be honoured later:
   * a library skill that is not in the library, a custom one with nothing in it, or the
   * same name twice. Failing here beats a project whose agents silently miss a skill.
   */
  private toSkillRows(dtos: ProjectSkillDto[]): NewProjectSkill[] {
    const seen = new Set<string>();
    return dtos.map((s) => {
      if (seen.has(s.name)) throw new BadRequestException(`skill "${s.name}" is listed twice`);
      seen.add(s.name);
      const roles = s.roles ?? [];
      if (s.source === "library") {
        if (!libraryHas(s.name)) {
          throw new BadRequestException(`"${s.name}" is not in the shared skill library`);
        }
        return { name: s.name, source: "library" as const, content: null, roles };
      }
      const content = (s.content ?? "").trim();
      if (!content) throw new BadRequestException(`custom skill "${s.name}" has no content`);
      return { name: s.name, source: "custom" as const, content, roles };
    });
  }

  /** Intake a spec (text or the contents of an .md file) and start orchestration. */
  @Post()
  async create(@Body() dto: CreateProjectDto) {
    const skills = this.toSkillRows(dto.skills ?? []);
    try {
      const { projectId } = await this.orchestrator.intake(dto.name, dto.spec, dto.budgetUsd, {
        repoDir: dto.repoDir,
        skills,
      });
      return await this.store.getProject(projectId);
    } catch (e) {
      // A repo that can't be adopted (missing, dirty, detached HEAD) is the caller's
      // mistake — report it as such instead of leaving a project that never plans.
      if (e instanceof RepoAdoptionError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  @Get()
  list() {
    return this.store.listProjects();
  }

  @Get(":id")
  async get(@Param("id") id: string) {
    const p = await this.store.getProject(id);
    if (!p) throw new NotFoundException(`project ${id} not found`);
    return p;
  }

  /**
   * Project policy. `allowPush` lifts the denylist's push ban for this project only —
   * pushing is the one agent action that leaves the machine, so it is explicit,
   * per project, and off until a human turns it on.
   */
  /** Delete a project for good: stops it, drops its tasks/runs/events, removes its repo. */
  @Delete(":id")
  @HttpCode(204)
  async remove(@Param("id") id: string): Promise<void> {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    await this.orchestrator.deleteProject(id);
  }

  @Patch(":id/policy")
  async policy(@Param("id") id: string, @Body() dto: UpdateProjectPolicyDto) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    const patch: Partial<ProjectView> = {
      ...(dto.allowPush !== undefined ? { allowPush: dto.allowPush } : {}),
      ...(dto.budgetUsd !== undefined ? { budgetMicroUsd: Math.round(dto.budgetUsd * 1_000_000) } : {}),
    };
    // Raising the cap lifts the ceiling for tasks not yet dispatched; tasks already failed on the
    // budget stop are revived with POST /:id/retry-failed (which now succeeds under the new cap).
    return this.store.patchProject(id, patch);
  }

  /** Stop the project: no new dispatch, and whatever is running right now is killed. */
  @Post(":id/stop")
  async stop(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    const { stopped } = await this.orchestrator.stop(id);
    return { ...(await this.store.getProject(id)), stoppedRuns: stopped };
  }

  /** Resume a stopped project — cut-off tasks continue from the branch they left. */
  @Post(":id/resume")
  async resume(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    await this.orchestrator.resume(id);
    return this.store.getProject(id);
  }

  /** Metrics for the board: where the time and the money went, and what was wasted. */
  @Get(":id/stats")
  async stats(@Param("id") id: string) {
    const project = await this.store.getProject(id);
    if (!project) throw new NotFoundException(`project ${id} not found`);
    return computeStats(this.store, project);
  }

  /** Revive every failed task (the usual fix after one failure cascaded). */
  @Post(":id/retry-failed")
  async retryFailed(@Param("id") id: string, @Body() dto: RetryDto) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    const { revived } = await this.orchestrator.retryFailed(id, { moreUsd: dto.moreUsd });
    return { revived: revived.length, project: await this.store.getProject(id) };
  }

  /** Run the whole plan again: every task back to `planned`, history kept. */
  @Post(":id/restart")
  async restart(@Param("id") id: string, @Body() dto: RetryDto) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    const { revived } = await this.orchestrator.restart(id, { moreUsd: dto.moreUsd });
    return { revived: revived.length, project: await this.store.getProject(id) };
  }

  @Get(":id/tasks")
  async tasks(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.listTasks(id);
  }

  /** The skills this project's agents follow on top of their role's. */
  @Get(":id/skills")
  async skills(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.listProjectSkills(id);
  }

  /**
   * Replace the project's skill set. Takes effect on the next agent run — a task already
   * running keeps the prompt it started with.
   */
  @Put(":id/skills")
  async setSkills(@Param("id") id: string, @Body() dto: SetProjectSkillsDto) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.setProjectSkills(id, this.toSkillRows(dto.skills));
  }
}
