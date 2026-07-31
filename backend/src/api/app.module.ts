import { Module } from "@nestjs/common";
import { EventsGateway } from "./gateway/events.gateway";
import { OrchestratorService } from "./orchestrator/orchestrator.service";
import { ProjectsController } from "./projects/projects.controller";
import { StoreModule } from "./store/store.module";
import { TasksController } from "./tasks/tasks.controller";

@Module({
  imports: [StoreModule],
  controllers: [ProjectsController, TasksController],
  providers: [OrchestratorService, EventsGateway],
})
export class AppModule {}
