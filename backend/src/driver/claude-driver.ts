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
 * through cmd.exe caps the command line at ~8191 chars. CreateProcess itself caps at
 * 32767, which is why the system prompt does NOT travel in argv — see `systemPrompt`
 * below. Only `.cmd`/`.bat` shims still need a shell, and those are the only case where
 * shell:true is used.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTelemetry } from "./stream-parser";
import { RunResult, StreamEvent } from "./types";

export interface RunAgentOptions {
  /** Working directory — normally the task's git worktree. */
  cwd: string;
  /** The agent prompt (task + prior feedback + recalled memory). Sent via stdin. */
  prompt: string;
  /**
   * Role prompt + skills + constitution, appended to the CLI's own system prompt.
   *
   * Written to a temp file and passed as `--append-system-prompt-file`, never as an argv
   * value. It used to ride in argv, which worked only while it stayed under the operating
   * system's command-line cap — Windows' CreateProcess allows 32767 characters, and the
   * moment a project added its own skills on top of the role's, the planner blew past it
   * and every run died with `spawn ENAMETOOLONG` before the agent started. A limit that
   * scales with how much instruction an operator writes is not a limit to live near.
   *
   * The file lives in a private temp dir outside every repository (so it cannot be
   * committed) and is removed when the run ends.
   */
  systemPrompt?: string;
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

/** A private directory outside every repo, holding one run's system prompt file. */
async function writeSystemPrompt(text: string): Promise<{ path: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "bos-agent-"));
  const path = join(dir, "system-prompt.md");
  await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
  return { path, dir };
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

  // By file, not by argv: see the note on `systemPrompt`.
  let promptDir: string | null = null;
  if (opts.systemPrompt) {
    const written = await writeSystemPrompt(opts.systemPrompt);
    promptDir = written.dir;
    args.push("--append-system-prompt-file", written.path);
  }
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
      // The prompt file outlives nothing: the run is over, and a stray copy of the role's
      // instructions in the temp dir helps no one.
      if (promptDir) void rm(promptDir, { recursive: true, force: true }).catch(() => undefined);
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
