import { Controller, Get, Inject, NotFoundException, Param } from "@nestjs/common";
import { IStore, STORE } from "../store/store.interface";

@Controller("api")
export class TasksController {
  constructor(@Inject(STORE) private readonly store: IStore) {}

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
