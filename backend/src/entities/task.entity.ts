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

  @Column({ type: "int", default: 0 })
  attempts!: number;

  /** Latest actionable feedback (gate output distilled, or failure reason). */
  @Column({ type: "text", nullable: true })
  feedback!: string | null;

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
