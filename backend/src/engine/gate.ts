import { spawn } from "node:child_process";

/**
 * The deterministic gate — the arbiter of "done" (see agents/skills/worktree-gate.md).
 * Runs stages in order, fail-fast: typecheck → lint → test → build. The first red
 * stage stops the gate and its output becomes the retry feedback.
 */

export interface GateStage {
  name: string;
  command: string;
  args: string[];
}

export interface GateStageResult {
  name: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  output: string; // trimmed stdout+stderr tail
}

export interface GateResult {
  passed: boolean;
  stages: GateStageResult[];
  /** Distilled, actionable feedback for the next attempt (empty when passed). */
  feedback: string;
}

/** Standard stages for an npm project, run via `npm run <script>`. */
export function npmStages(): GateStage[] {
  return [
    { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
    { name: "lint", command: "npm", args: ["run", "lint"] },
    { name: "test", command: "npm", args: ["run", "test"] },
    { name: "build", command: "npm", args: ["run", "build"] },
  ];
}

const MAX_OUTPUT = 4000;

function runStage(
  stage: GateStage,
  cwd: string,
  timeoutMs: number,
): Promise<GateStageResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    // npm is a .cmd on Windows → needs a shell there; all argv are static (no
    // injection surface). Non-npm test stages spawn directly without a shell.
    const useShell = process.platform === "win32" && stage.command === "npm";
    const child = spawn(stage.command, stage.args, {
      cwd,
      shell: useShell,
      windowsHide: true,
    });
    let out = "";
    const append = (c: Buffer) => {
      out += c.toString("utf8");
      if (out.length > MAX_OUTPUT * 2) out = out.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolve({
        name: stage.name,
        passed: code === 0,
        exitCode: code,
        durationMs: Date.now() - start,
        output: out.trim().slice(-MAX_OUTPUT),
      });
    };
    child.on("error", (e) => {
      out += `\n[spawn error] ${e.message}`;
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

export interface RunGateOptions {
  cwd: string;
  stages?: GateStage[];
  /** Per-stage timeout. */
  timeoutMs?: number;
}

export async function runGate(opts: RunGateOptions): Promise<GateResult> {
  const stages = opts.stages ?? npmStages();
  const timeoutMs = opts.timeoutMs ?? 5 * 60_000;
  const results: GateStageResult[] = [];

  for (const stage of stages) {
    const r = await runStage(stage, opts.cwd, timeoutMs);
    results.push(r);
    if (!r.passed) {
      // fail-fast: stop at the first red stage.
      return {
        passed: false,
        stages: results,
        feedback: `Gate failed at "${r.name}" (exit ${r.exitCode}):\n${r.output}`,
      };
    }
  }
  return { passed: true, stages: results, feedback: "" };
}
