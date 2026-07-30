import { Body, Controller, Get, NotFoundException, Param, Post } from "@nestjs/common";
import { OrchestratorService } from "../orchestrator/orchestrator.service";
import { StoreService } from "../store/store.service";
import { CreateProjectDto } from "./dto";

@Controller("api/projects")
export class ProjectsController {
  constructor(
    private readonly store: StoreService,
    private readonly orchestrator: OrchestratorService,
  ) {}

  /** Intake a spec (text or the contents of an .md file) and start orchestration. */
  @Post()
  create(@Body() dto: CreateProjectDto) {
    const { projectId } = this.orchestrator.intake(dto.name, dto.spec, dto.budgetUsd);
    return this.store.getProject(projectId);
  }

  @Get()
  list() {
    return this.store.listProjects();
  }

  @Get(":id")
  get(@Param("id") id: string) {
    const p = this.store.getProject(id);
    if (!p) throw new NotFoundException(`project ${id} not found`);
    return p;
  }

  @Get(":id/tasks")
  tasks(@Param("id") id: string) {
    if (!this.store.getProject(id)) throw new NotFoundException(`project ${id} not found`);
    return this.store.listTasks(id);
  }
}
