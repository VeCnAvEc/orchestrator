import { Body, Controller, Get, Inject, NotFoundException, Param, Post } from "@nestjs/common";
import { OrchestratorService } from "../orchestrator/orchestrator.service";
import { IStore, STORE } from "../store/store.interface";
import { CreateProjectDto } from "./dto";

@Controller("api/projects")
export class ProjectsController {
  constructor(
    @Inject(STORE) private readonly store: IStore,
    private readonly orchestrator: OrchestratorService,
  ) {}

  /** Intake a spec (text or the contents of an .md file) and start orchestration. */
  @Post()
  async create(@Body() dto: CreateProjectDto) {
    const { projectId } = await this.orchestrator.intake(dto.name, dto.spec, dto.budgetUsd);
    return this.store.getProject(projectId);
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

  @Get(":id/tasks")
  async tasks(@Param("id") id: string) {
    if (!(await this.store.getProject(id))) throw new NotFoundException(`project ${id} not found`);
    return this.store.listTasks(id);
  }
}
