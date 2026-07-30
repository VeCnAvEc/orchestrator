import { Module } from "@nestjs/common";
import { EventsGateway } from "./gateway/events.gateway";
import { OrchestratorService } from "./orchestrator/orchestrator.service";
import { ProjectsController } from "./projects/projects.controller";
import { StoreService } from "./store/store.service";
import { TasksController } from "./tasks/tasks.controller";

@Module({
  controllers: [ProjectsController, TasksController],
  providers: [StoreService, OrchestratorService, EventsGateway],
})
export class AppModule {}
