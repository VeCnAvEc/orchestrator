import { Body, Controller, Get, Inject, NotFoundException, Param, Patch, Post } from "@nestjs/common";
import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { OrchestratorService } from "../orchestrator/orchestrator.service";
import { IStore, STORE } from "../store/store.interface";

/** Reviving a task grants it another allowance; the amount is explicit and bounded. */
export class RetryTaskDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  moreUsd?: number;
}

/** Change a task's complexity tier live (1..6) — recomputes its turn/money budget. */
export class SetComplexityDto {
  @IsInt()
  @Min(1)
  @Max(6)
  complexity!: number;
}

/** A question for the in-app assistant about a task. */
export class AssistantDto {
  @IsString()
  @MaxLength(4_000)
  message!: string;
}

@Controller("api")
export class TasksController {
  constructor(
    @Inject(STORE) private readonly store: IStore,
    private readonly orchestrator: OrchestratorService,
  ) {}

  /**
   * Bring a failed task back: attempts start over, it gets a fresh allowance, and it
   * continues from the branch its last attempt left (if that attempt was cut off or
   * stopped by a cap). Tasks that failed only because this one did come back too.
   */
  @Post("tasks/:id/retry")
  async retry(@Param("id") id: string, @Body() dto: RetryTaskDto) {
    if (!(await this.store.getTask(id))) throw new NotFoundException(`task ${id} not found`);
    const { revived } = await this.orchestrator.retryTask(id, { moreUsd: dto.moreUsd });
    return { revived: revived.length, task: await this.store.getTask(id) };
  }

  /**
   * Change a task's complexity tier on the fly. Takes effect on the task's next run
   * (bigger tier ⇒ more turns + a higher money cap). Does not interrupt a running attempt.
   */
  @Patch("tasks/:id/complexity")
  async setComplexity(@Param("id") id: string, @Body() dto: SetComplexityDto) {
    if (!(await this.store.getTask(id))) throw new NotFoundException(`task ${id} not found`);
    return this.store.patchTask(id, { complexity: dto.complexity });
  }

  /** Ask the in-app AI assistant about this task (#6). */
  @Post("tasks/:id/assistant")
  async assistant(@Param("id") id: string, @Body() dto: AssistantDto) {
    if (!(await this.store.getTask(id))) throw new NotFoundException(`task ${id} not found`);
    return this.orchestrator.assistant(id, dto.message);
  }

  @Get("tasks/:id")
  async task(@Param("id") id: string) {
    const t = await this.store.getTask(id);
    if (!t) throw new NotFoundException(`task ${id} not found`);
    return t;
  }

  @Get("tasks/:id/runs")
  async runs(@Param("id") id: string) {
    if (!(await this.store.getTask(id))) throw new NotFoundException(`task ${id} not found`);
    return this.store.listRuns(id);
  }

  @Get("runs/:id")
  async run(@Param("id") id: string) {
    const r = await this.store.getRun(id);
    if (!r) throw new NotFoundException(`run ${id} not found`);
    return r;
  }

  @Get("runs/:id/events")
  async events(@Param("id") id: string) {
    if (!(await this.store.getRun(id))) throw new NotFoundException(`run ${id} not found`);
    return this.store.listEvents(id);
  }
}
