import { Module } from "@nestjs/common";
import { EventsGateway } from "./gateway/events.gateway";
import { OrchestratorService } from "./orchestrator/orchestrator.service";
import { ProjectsController } from "./projects/projects.controller";
import { StoreModule } from "./store/store.module";
import { TasksController } from "./tasks/tasks.controller";
import { SkillsController } from "./skills/skills.controller";
import { ModelsController } from "./models/models.controller";
import { CredentialsController } from "../credentials/credentials.controller";
import { CredentialsService } from "../credentials/credentials.service";

@Module({
  imports: [StoreModule],
  controllers: [
    ProjectsController,
    TasksController,
    SkillsController,
    ModelsController,
    CredentialsController,
  ],
  providers: [OrchestratorService, EventsGateway, CredentialsService],
})
export class AppModule {}
