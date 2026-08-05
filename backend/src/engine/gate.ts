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

/**
 * How a stage's output is kept when it is far too big to keep all of.
 *
 * Keeping the tail is the obvious choice and it is wrong for a monorepo. `npm run test
 * --workspaces` does not stop at the first failing package — it runs all of them and exits
 * non-zero at the end — so the failure is printed early and thousands of characters of
 * *passing* output follow it. A task was failed six times at `test` and the feedback it was
 * handed read "Gate failed at test (exit 1)" followed by a wall of green checkmarks: the
 * only run output that survived was three packages that passed. The agent was being asked
 * to fix something it could not see.
 *
 * So three regions are kept: the head, the tail, and any line anywhere in between that looks
 * like a failure. All three are bounded, and the whole thing is assembled only on failure —
 * a stage that passed says all it needs to say in its tail.
 */
const HEAD_CHARS = 1500;
const TAIL_CHARS = 2500;
const MARKED_CHARS = 2500;

/**
 * Lines worth keeping from the middle. Deliberately broad: a missed failure line costs an
 * attempt, an extra line costs a few tokens. Covers vitest/jest, tsc, eslint, npm's own
 * workspace error block, and cargo/rustc.
 */
const FAILURE_LINE =
  /(^|\s)(FAIL\b|✕|×|✗|✘|npm error|ERR!|error TS\d|error\[E\d|AssertionError|Assertion|panicked at|Expected|Received|Unhandled|Cannot find|SyntaxError|TypeError|ReferenceError|\d+ failed|failed with)/;

/** Accumulates a stage's output in bounded head/marked/tail regions instead of a rolling tail. */
class StageOutput {
  private head = "";
  private tail = "";
  private marked: string[] = [];
  private markedLen = 0;
  private partial = "";
  private truncated = false;

  append(chunk: string): void {
    if (this.head.length < HEAD_CHARS) this.head += chunk.slice(0, HEAD_CHARS - this.head.length);

    // Scan complete lines for failure signatures before they can roll out of the tail.
    this.partial += chunk;
    const lines = this.partial.split(/\r?\n/);
    this.partial = lines.pop() ?? "";
    for (const line of lines) this.mark(line);

    this.tail += chunk;
    if (this.tail.length > TAIL_CHARS * 2) {
      this.tail = this.tail.slice(-TAIL_CHARS * 2);
      this.truncated = true;
    }
  }

  /** Anything the process never terminated with a newline still counts. */
  private flush(): void {
    if (this.partial) {
      this.mark(this.partial);
      this.partial = "";
    }
  }

  private mark(line: string): void {
    if (this.markedLen >= MARKED_CHARS || !FAILURE_LINE.test(line)) return;
    const trimmed = line.trim().slice(0, 300);
    if (!trimmed) return;
    this.marked.push(trimmed);
    this.markedLen += trimmed.length + 1;
  }

  /**
   * A passing stage gets its tail — nobody reads it. A failing one gets everything that might
   * explain the failure, with the regions labelled so the agent is not left guessing whether
   * it is looking at a contiguous log.
   */
  render(passed: boolean): string {
    this.flush();
    const tail = this.tail.slice(-TAIL_CHARS).trim();
    if (passed) return tail.slice(-MAX_OUTPUT);
    if (!this.truncated && this.tail.length <= TAIL_CHARS) return tail;

    const parts = [`--- first ${HEAD_CHARS} chars ---`, this.head.trim()];
    if (this.marked.length) {
      parts.push(`--- failure lines from the middle (${this.marked.length}) ---`, this.marked.join("\n"));
    }
    parts.push(`--- last ${TAIL_CHARS} chars ---`, tail);
    return parts.join("\n");
  }
}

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
    const out = new StageOutput();
    const append = (c: Buffer) => out.append(c.toString("utf8"));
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
        output: out.render(code === 0),
        ...(stage.scope ? { scope: stage.scope } : {}),
      });
    };
    child.on("error", (e) => {
      out.append(`\n[spawn error] ${e.message}`);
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
