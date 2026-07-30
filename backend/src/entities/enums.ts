export enum ProjectStatus {
  Intake = "intake",
  Planning = "planning",
  Running = "running",
  Done = "done",
  Failed = "failed",
  Paused = "paused",
}

export enum TaskStatus {
  Planned = "planned",
  Queued = "queued",
  Running = "running",
  Done = "done",
  Failed = "failed",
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
  Qa = "qa",
  Security = "security",
  Validator = "validator",
}
