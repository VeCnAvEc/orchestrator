import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
} from "@nestjs/common";
import { IsBoolean, IsOptional } from "class-validator";
import { OrchestratorService } from "../orchestrator/orchestrator.service";
import { RepoAdoptionError } from "../orchestrator/workspace";
import { IStore, STORE } from "../store/store.interface";
import { CreateProjectDto } from "./dto";

/** What a human may change about a running project. Today: how far agents may act. */
export class UpdateProjectPolicyDto {
  @IsOptional()
  @IsBoolean()
  allowPush?: boolean;
}

@Controller("api/projects")
export class ProjectsController {
  constructor(
    @Inject(STORE) private readonly store: IStore,
    private readonly orchestrator: OrchestratorService,
  ) {}

  /** Intake a spec (text or the contents of an .md file) and start orchestration. */
  @Post()
  async create(@Body() dto: CreateProjectDto) {
    try {
      const { projectId } = await this.orchestrator.intake(dto.name, dto.spec, dto.budgetUsd, {
        repoDir: dto.repoDir,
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
  @Patch(":id/policy")
  async policy(@Param("id") id: string, @Body() dto: UpdateProjectPolicyDto) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.patchProject(id, {
      ...(dto.allowPush !== undefined ? { allowPush: dto.allowPush } : {}),
    });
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

  @Get(":id/tasks")
  async tasks(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.listTasks(id);
  }
}
