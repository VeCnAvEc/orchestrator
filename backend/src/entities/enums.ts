export enum ProjectStatus {
  Intake = "intake",
  Planning = "planning",
  Running = "running",
  Done = "done",
  Failed = "failed",
  Paused = "paused",
  /** Nothing left the agents can do: every remaining task waits on a human (#14). */
  NeedsHuman = "needs_human",
}

export enum TaskStatus {
  Planned = "planned",
  Queued = "queued",
  Running = "running",
  Done = "done",
  Failed = "failed",
  /**
   * Parked for a human: the task needs an external credential, access or approval no
   * agent can obtain (a bot token, an app review, a payment method). Not terminal and
   * not a failure — it costs no retries and blocks its dependents until a human resolves it.
   */
  NeedsHuman = "needs_human",
}

export enum RunStatus {
  Running = "running",
  Success = "success",
  Failed = "failed",
  Killed = "killed",
}

export enum AgentRole {
  Planner = "planner",
  Backend = "backend",
  Frontend = "frontend",
  /** Owns look & feel: layout, design tokens, component polish, responsive/theming. */
  Designer = "designer",
  Qa = "qa",
  Security = "security",
  Validator = "validator",
}
