import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from "typeorm";
import { Run } from "./run.entity";

/** Append-only telemetry log — each parsed stream-json event, streamed to the UI. */
@Entity("event")
@Index(["runId", "seq"])
export class Event {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Index()
  @Column({ type: "uuid" })
  runId!: string;

  @ManyToOne(() => Run, (r) => r.events, { onDelete: "CASCADE" })
  @JoinColumn({ name: "runId" })
  run!: Run;

  /** Monotonic sequence within a run (ordering without relying on timestamps). */
  @Column({ type: "int" })
  seq!: number;

  /** Event type from the stream (system | assistant | rate_limit_event | result | gate | ...). */
  @Column({ type: "text" })
  type!: string;

  @Column({ type: "jsonb" })
  payload!: Record<string, unknown>;

  @CreateDateColumn({ type: "timestamptz" })
  ts!: Date;
}
