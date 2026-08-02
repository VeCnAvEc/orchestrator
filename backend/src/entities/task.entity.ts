import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from "typeorm";
import { HumanRequest } from "../engine/human";
import { AgentRole, TaskStatus } from "./enums";
import { Project } from "./project.entity";
import { Run } from "./run.entity";

@Entity("task")
@Index(["projectId", "status"])
export class Task {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Index()
  @Column({ type: "uuid" })
  projectId!: string;

  @ManyToOne(() => Project, (p) => p.tasks, { onDelete: "CASCADE" })
  @JoinColumn({ name: "projectId" })
  project!: Project;

  @Column({ type: "text" })
  title!: string;

  @Column({ type: "text" })
  description!: string;

  /** The checkable definition of done the gate/QA target. */
  @Column({ type: "text", default: "" })
  acceptance!: string;

  @Column({ type: "enum", enum: AgentRole, default: AgentRole.Backend })
  role!: AgentRole;

  @Index()
  @Column({ type: "enum", enum: TaskStatus, default: TaskStatus.Planned })
  status!: TaskStatus;

  /** Task ids this task depends on (DAG edges). */
  @Column({ type: "jsonb", default: () => "'[]'" })
  deps!: string[];

  /** Planner-assigned difficulty tier (1..6); drives the task's turn/money budget. */
  @Column({ type: "int", default: 3 })
  complexity!: number;

  /** Scheduling order within the ready set (lower runs first). */
  @Column({ type: "int", default: 0 })
  priority!: number;

  /**
   * Model the current attempt runs on — the router's decision, stamped when the attempt
   * starts and left in place afterwards (so a finished task still says what ran it). It
   * duplicates `run.model` on purpose: the board shows it per card, and reading it off
   * the task avoids fetching every task's runs to render one badge.
   */
  @Column({ type: "text", nullable: true })
  model!: string | null;

  /**
   * Commit count on the task branch at the end of the last attempt. Auto-escalation
   * compares this to the branch now: more commits ⇒ the attempt made real progress
   * (grant more turns/budget), same ⇒ it was looping (don't throw money at it).
   */
  @Column({ type: "int", default: 0 })
  progressCommits!: number;

  @Column({ type: "int", default: 0 })
  attempts!: number;

  /** Latest actionable feedback (gate output distilled, or failure reason). */
  @Column({ type: "text", nullable: true })
  feedback!: string | null;

  /**
   * What a human must do before this task can continue (status `needs_human`): the
   * credential/access/approval no agent can obtain, where to get it, and what to paste
   * back. Set by the planner up front or by an agent escalating mid-run.
   */
  @Column({ type: "jsonb", nullable: true })
  humanRequest!: HumanRequest | null;

  // Aggregated telemetry across this task's runs (retries).
  @Column({ type: "bigint", default: 0 })
  tokensIn!: string;

  @Column({ type: "bigint", default: 0 })
  tokensOut!: string;

  @Column({ type: "bigint", default: 0 })
  costMicroUsd!: string;

  /** Extra allowance granted by a human reviving this task (added to the role cap). */
  @Column({ type: "bigint", default: 0 })
  budgetBoostMicroUsd!: string;

  @OneToMany(() => Run, (r) => r.task)
  runs!: Run[];

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
