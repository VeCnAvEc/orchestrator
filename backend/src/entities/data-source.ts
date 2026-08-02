import "reflect-metadata";
import { DataSource } from "typeorm";
import { Project } from "./project.entity";
import { ProjectSkill } from "./project-skill.entity";
import { Task } from "./task.entity";
import { Run } from "./run.entity";
import { Event } from "./event.entity";
import { MIGRATIONS } from "../migrations";

/**
 * TypeORM data source. `synchronize` is OFF by design (see agents/skills/database.md)
 * — schema ships as migrations. Used by the CLI (migration:run) and, later, by Nest.
 */
export const AppDataSource = new DataSource({
  type: "postgres",
  url: process.env.DATABASE_URL ?? "postgres://bos:bos_dev_pw@localhost:5432/bos",
  entities: [Project, ProjectSkill, Task, Run, Event],
  migrations: MIGRATIONS,
  synchronize: false,
  logging: ["error", "warn"],
});
