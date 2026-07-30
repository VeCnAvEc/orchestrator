import { Controller, Get, NotFoundException, Param } from "@nestjs/common";
import { StoreService } from "../store/store.service";

@Controller("api")
export class TasksController {
  constructor(private readonly store: StoreService) {}

  @Get("tasks/:id")
  task(@Param("id") id: string) {
    const t = this.store.getTask(id);
    if (!t) throw new NotFoundException(`task ${id} not found`);
    return t;
  }

  @Get("tasks/:id/runs")
  runs(@Param("id") id: string) {
    if (!this.store.getTask(id)) throw new NotFoundException(`task ${id} not found`);
    return this.store.listRuns(id);
  }

  @Get("runs/:id")
  run(@Param("id") id: string) {
    const r = this.store.getRun(id);
    if (!r) throw new NotFoundException(`run ${id} not found`);
    return r;
  }

  @Get("runs/:id/events")
  events(@Param("id") id: string) {
    if (!this.store.getRun(id)) throw new NotFoundException(`run ${id} not found`);
    return this.store.listEvents(id);
  }
}
