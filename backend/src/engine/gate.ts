import { spawn } from "node:child_process";

/**
 * The deterministic gate — the arbiter of "done" (see agents/skills/worktree-gate.md).
 * Runs stages in order, fail-fast: typecheck → lint → test → build. The first red
 * stage stops the gate and its output becomes the retry feedback.
 */

/** A stage that runs an external command and passes on exit code 0. */
export interface CommandStage {
  name: string;
  command: string;
  args: string[];
  /**
   * How this stage was narrowed for this run ("related to 3 changed file(s)",
   * "incremental") — recorded on the result so a fast gate is visible, not silent.
   */
  scope?: string;
  /**
   * Args to fall back to when `args` fails. Used for the speed levers (#12): a narrowed
   * or incremental run is an optimization, and a toolchain that does not support it must
   * not turn that into a red gate — the plain re-run is what counts.
   */
  fallbackArgs?: string[];
  /**
   * Exit codes that mean the stage genuinely failed, so `fallbackArgs` must NOT be tried.
   * A test runner exits 1 for "tests failed" (real — re-running the full suite would just
   * cost minutes to reach the same verdict) but 2 or a spawn error for "I could not run",
   * which is exactly when the plain command deserves a chance.
   */
  hardFailCodes?: number[];
  /**
   * Extra environment for this stage, merged over the daemon's own. Used to point a
   * toolchain at a per-task cache (`CARGO_TARGET_DIR`) so a second attempt is not a
   * cold rebuild — for Rust that is the difference between a gate of seconds and one
   * of minutes, paid for on every retry.
   */
  env?: Record<string, string>;
  /**
   * Per-stage timeout override. A cold `cargo build` that pulls a dependency tree can
   * take many minutes on its first run; killing it at the default would turn "slow" into
   * "red" and cost the task a retry for something that was never wrong.
   */
  timeoutMs?: number;
}

/**
 * A stage implemented in-process (e.g. "the agent actually committed its work").
 * Same contract as a command stage: it either passes or produces the feedback output.
 */
export interface CheckStage {
  name: string;
  check: (cwd: string) => Promise<{ passed: boolean; output: string }>;
}

export type GateStage = CommandStage | CheckStage;

const isCheck = (s: GateStage): s is CheckStage =>
  typeof (s as CheckStage).check === "function";

export interface GateStageResult {
  name: string;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  output: string; // trimmed stdout+stderr tail
  /** Present when the stage ran narrowed/incremental rather than over the whole repo. */
  scope?: string;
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

/** Node package runners are .cmd shims on Windows and need a shell there. */
const SHIMMED = new Set(["npm", "npx", "yarn", "pnpm"]);

function spawnStage(
  stage: CommandStage,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<GateStageResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    // The shims above need a shell on Windows; all argv are built here from the repo's
    // own package.json and git output, never from agent-authored text.
    const useShell = process.platform === "win32" && SHIMMED.has(stage.command);
    const child = spawn(stage.command, args, {
      cwd,
      shell: useShell,
      windowsHide: true,
      ...(stage.env ? { env: { ...process.env, ...stage.env } } : {}),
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
        ...(stage.scope ? { scope: stage.scope } : {}),
      });
    };
    child.on("error", (e) => {
      out += `\n[spawn error] ${e.message}`;
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

/**
 * Run one command stage, retrying without the speed flags if they were the problem.
 * A repo whose toolchain rejects `--incremental` / `--cache` must still be judged on
 * its real output, so the plain re-run is the one that counts.
 */
async function runStage(
  stage: CommandStage,
  cwd: string,
  timeoutMs: number,
): Promise<GateStageResult> {
  // A stage may need longer than the gate's default (a cold `cargo build` does).
  const limit = stage.timeoutMs ?? timeoutMs;
  const first = await spawnStage(stage, stage.args, cwd, limit);
  if (first.passed || !stage.fallbackArgs) return first;
  if (first.exitCode !== null && stage.hardFailCodes?.includes(first.exitCode)) return first;
  return spawnStage({ ...stage, scope: undefined }, stage.fallbackArgs, cwd, limit);
}

async function runCheckStage(stage: CheckStage, cwd: string): Promise<GateStageResult> {
  const start = Date.now();
  try {
    const r = await stage.check(cwd);
    return {
      name: stage.name,
      passed: r.passed,
      exitCode: r.passed ? 0 : 1,
      durationMs: Date.now() - start,
      output: r.output.slice(-MAX_OUTPUT),
    };
  } catch (e) {
    return {
      name: stage.name,
      passed: false,
      exitCode: null,
      durationMs: Date.now() - start,
      output: `[check error] ${(e as Error).message}`,
    };
  }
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
    const r = isCheck(stage)
      ? await runCheckStage(stage, opts.cwd)
      : await runStage(stage, opts.cwd, timeoutMs);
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
