/**
 * Agent driver: spawn the `claude` CLI in headless stream-json mode inside a
 * target directory (a git worktree), stream its events, enforce a wall-clock
 * timeout + abort, and return normalized telemetry.
 *
 * Security (see agents/skills/security.md §0):
 *  - The prompt is passed via STDIN, never as a shell argument → no quoting/
 *    injection surface.
 *  - A stale ANTHROPIC_API_KEY is stripped from the child env — runs use the
 *    logged-in subscription.
 *
 * Windows note: a native `claude.exe` is spawned directly (no cmd.exe). Routing
 * through cmd.exe caps the command line at ~8191 chars, and `--append-system-prompt`
 * (role + skills) is ~22 KB — it overflowed with "the command line is too long".
 * CreateProcess allows 32767 chars, which fits. Only `.cmd`/`.bat` shims still need a
 * shell, and those are the only case where shell:true is used.
 */
import { spawn } from "node:child_process";
import { buildTelemetry } from "./stream-parser";
import { RunResult, StreamEvent } from "./types";

export interface RunAgentOptions {
  /** Working directory — normally the task's git worktree. */
  cwd: string;
  /** The agent prompt (role + skills + task + prior feedback). Sent via stdin. */
  prompt: string;
  /** Model alias for the router (e.g. "opus" | "sonnet" | "haiku"). */
  model?: string;
  /** Hard cap on agent turns. */
  maxTurns?: number;
  /** Wall-clock timeout in ms; the process is killed on expiry. */
  timeoutMs?: number;
  /** CLI binary; default "claude" (or process.env.CLAUDE_BIN). */
  bin?: string;
  /** argv inserted before the standard flags — used by tests to run a fake binary. */
  argvPrefix?: string[];
  /** Permission mode for the spawned agent (real coding runs use "bypassPermissions"
   *  because the worktree + denylist are the sandbox). Omitted by default. */
  permissionMode?: "default" | "acceptEdits" | "bypassPermissions" | "plan";
  /** Extra CLI flags. */
  extraArgs?: string[];
  /** Live event callback — each parsed stream-json line (for the event log / UI). */
  onEvent?: (event: StreamEvent) => void;
  /** External cancellation. */
  signal?: AbortSignal;
  /** Env overrides merged over a sanitized copy of process.env. */
  env?: NodeJS.ProcessEnv;
}

/** Reason a run ended, for telemetry notes. */
export type EndReason = "closed" | "timeout" | "aborted";

function sanitizedEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  // Force subscription usage; never leak a stale API key into the child.
  delete env.ANTHROPIC_API_KEY;
  return env;
}

export async function runAgent(opts: RunAgentOptions): Promise<RunResult> {
  const bin = opts.bin ?? process.env.CLAUDE_BIN ?? "claude";
  const args = [
    ...(opts.argvPrefix ?? []),
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.maxTurns) args.push("--max-turns", String(opts.maxTurns));
  if (opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
  if (opts.extraArgs) args.push(...opts.extraArgs);

  // Only .cmd/.bat launchers need cmd.exe; a native .exe (or bare name resolving to one)
  // must be spawned directly so the ~22 KB --append-system-prompt clears cmd.exe's
  // ~8191-char command-line cap. See the Windows note above.
  const useShell =
    process.platform === "win32" && !opts.argvPrefix && /\.(cmd|bat)$/i.test(bin);

  const notes: string[] = [];
  let endReason: EndReason = "closed";

  return await new Promise<RunResult>((resolve) => {
    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: sanitizedEnv(opts.env),
      shell: useShell,
      windowsHide: true,
    });

    let stdout = "";
    let lineBuf = "";

    const flushLine = (line: string) => {
      const t = line.trim();
      if (!t) return;
      if (opts.onEvent) {
        try {
          opts.onEvent(JSON.parse(t) as StreamEvent);
        } catch {
          /* partial/non-JSON — full parse happens at close */
        }
      }
    };

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          endReason = "timeout";
          notes.push(`killed: timeout after ${opts.timeoutMs}ms`);
          child.kill("SIGKILL");
        }, opts.timeoutMs)
      : undefined;

    const onAbort = () => {
      endReason = "aborted";
      notes.push("killed: aborted");
      child.kill("SIGKILL");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      lineBuf += text;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? "";
      for (const line of lines) flushLine(line);
    });

    let stderr = "";
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });

    const finalize = (code: number | null) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (lineBuf.trim()) flushLine(lineBuf);
      if (stderr.trim()) notes.push(`stderr: ${stderr.trim().slice(0, 500)}`);
      const { telemetry, notes: parseNotes } = buildTelemetry(stdout, code);
      // Timeout/abort force the outcome regardless of what (if anything) parsed.
      if (endReason === "timeout" || endReason === "aborted") {
        telemetry.outcome = "incomplete";
        telemetry.terminalReason = endReason;
      }
      resolve({ telemetry, exitCode: code, notes: [...notes, ...parseNotes] });
    };

    child.on("error", (err) => {
      notes.push(`spawn error: ${err.message}`);
      finalize(null);
    });
    child.on("close", (code) => finalize(code));

    // Prompt via stdin — no shell/arg injection surface.
    // Guard against EPIPE if the child exits before reading stdin.
    child.stdin.on("error", () => {});
    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
}
