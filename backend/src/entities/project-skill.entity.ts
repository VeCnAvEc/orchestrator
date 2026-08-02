import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  Unique,
} from "typeorm";
import { Project } from "./project.entity";

/**
 * A skill attached to ONE project — the instructions its agents must follow on top of
 * whatever their role already carries from `agents/manifest.json`.
 *
 * Two kinds, and the difference is where the text lives:
 *  - `library` — a pick from the shared library (`agents/skills/*.md`). Only the name is
 *    stored, so the file stays the single source of truth and an edit on the Skills page
 *    reaches every project using it on their next run.
 *  - `custom`  — written or uploaded for this project alone. The markdown lives here, in
 *    the row: it belongs to the project, not to the shared library.
 */
@Entity("project_skill")
@Unique(["projectId", "name"])
export class ProjectSkill {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Index()
  @Column({ type: "uuid" })
  projectId!: string;

  @ManyToOne(() => Project, { onDelete: "CASCADE" })
  @JoinColumn({ name: "projectId" })
  project!: Project;

  /** Slug (`[a-z0-9-]`) — for a library skill, the file name without `.md`. */
  @Column({ type: "text" })
  name!: string;

  /** `library` (reference into agents/skills) or `custom` (markdown stored below). */
  @Column({ type: "text", default: "library" })
  source!: string;

  /** The markdown, for `custom` skills. Null for `library` ones — those are read fresh. */
  @Column({ type: "text", nullable: true })
  content!: string | null;

  /** Roles this skill is given to. Empty = every role, including the planner. */
  @Column({ type: "jsonb", default: () => "'[]'" })
  roles!: string[];

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
