import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { ProjectStatus } from "./enums";
import { Task } from "./task.entity";

@Entity("project")
export class Project {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "text" })
  name!: string;

  /** Raw spec (TZ) as submitted — the source of truth for the planner. */
  @Column({ type: "text" })
  spec!: string;

  @Index()
  @Column({ type: "enum", enum: ProjectStatus, default: ProjectStatus.Intake })
  status!: ProjectStatus;

  /** 0..1 — done tasks / total tasks. */
  @Column({ type: "real", default: 0 })
  progress!: number;

  /** Absolute path to the target git repo the orchestrator builds into. */
  @Column({ type: "text", nullable: true })
  repoDir!: string | null;

  /** Branch tasks branch off and merge back into (an adopted repo may not use `main`). */
  @Column({ type: "text", nullable: true })
  baseBranch!: string | null;

  /** `greenfield` (build it) or `delta` (a change on an existing codebase). */
  @Column({ type: "text", nullable: true })
  planMode!: string | null;

  /** Slug of the change proposal committed to the target repo (delta mode). */
  @Column({ type: "text", nullable: true })
  changeSlug!: string | null;

  /** May agents push from this project's repo? Off by default — pushing leaves the machine. */
  @Column({ type: "boolean", default: false })
  allowPush!: boolean;

  /** Project-level budget cap, integer micro-USD. */
  @Column({ type: "bigint", default: 0 })
  budgetMicroUsd!: string;

  /** Spend to date, integer micro-USD (Σ run costs). */
  @Column({ type: "bigint", default: 0 })
  spentMicroUsd!: string;

  @OneToMany(() => Task, (t) => t.project)
  tasks!: Task[];

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
