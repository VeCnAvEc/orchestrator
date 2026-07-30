import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
} from "typeorm";
import { AgentRole, RunStatus } from "./enums";
import { Task } from "./task.entity";
import { Event } from "./event.entity";

/** One execution of one agent for one task. A task has many runs = its retries. */
@Entity("run")
export class Run {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Index()
  @Column({ type: "uuid" })
  taskId!: string;

  @ManyToOne(() => Task, (t) => t.runs, { onDelete: "CASCADE" })
  @JoinColumn({ name: "taskId" })
  task!: Task;

  @Column({ type: "int" })
  attempt!: number;

  @Column({ type: "enum", enum: AgentRole })
  role!: AgentRole;

  /** Model the router chose for this run (Eval material). */
  @Column({ type: "text", nullable: true })
  model!: string | null;

  @Column({ type: "text", nullable: true })
  branch!: string | null;

  @Column({ type: "enum", enum: RunStatus, default: RunStatus.Running })
  status!: RunStatus;

  /** Driver outcome classification: ok | incomplete | retryable | fatal. */
  @Column({ type: "text", nullable: true })
  outcome!: string | null;

  @Column({ type: "int", default: 0 })
  numTurns!: number;

  @Column({ type: "int", default: 0 })
  durationMs!: number;

  @Column({ type: "bigint", default: 0 })
  tokensIn!: string;

  @Column({ type: "bigint", default: 0 })
  tokensOut!: string;

  @Column({ type: "bigint", default: 0 })
  costMicroUsd!: string;

  /** claude session id, for correlating/resuming. */
  @Column({ type: "text", nullable: true })
  sessionId!: string | null;

  /** Deterministic gate results (typecheck/lint/test/build). */
  @Column({ type: "jsonb", nullable: true })
  gateResult!: Record<string, unknown> | null;

  /** Pointer/inline note to the transcript. */
  @Column({ type: "text", nullable: true })
  transcriptRef!: string | null;

  @OneToMany(() => Event, (e) => e.run)
  events!: Event[];

  @CreateDateColumn({ type: "timestamptz" })
  startedAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  endedAt!: Date | null;
}
