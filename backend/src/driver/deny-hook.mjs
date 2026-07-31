#!/usr/bin/env node
/**
 * PreToolUse hook: the command denylist, enforced OUTSIDE the model.
 *
 * The orchestrator passes this script to the `claude` CLI as a PreToolUse hook for
 * Bash (see claude-runner.ts). The CLI pipes the proposed tool call as JSON on stdin;
 * exiting with code 2 blocks the call and feeds stderr back to the agent as the reason.
 * A prompt saying "don't run rm -rf" is not a control — this is.
 *
 * Patterns come from agents/manifest.json (single source of truth for the roster).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readStdin() {
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (buf += c));
    process.stdin.on("end", () => resolve(buf));
    process.stdin.on("error", () => resolve(buf));
  });
}

const patterns = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "agents", "manifest.json"), "utf8"));
    return manifest.denylist?.patterns ?? [];
  } catch {
    return [];
  }
})();

const input = await readStdin();
let payload = {};
try {
  payload = JSON.parse(input || "{}");
} catch {
  process.exit(0); // unparseable payload: fail open on the hook, the CLI still asks
}

const command = payload?.tool_input?.command;
if (typeof command !== "string" || !command.trim()) process.exit(0);

for (const p of patterns) {
  let re;
  try {
    re = new RegExp(p, "i");
  } catch {
    continue; // a malformed pattern must not disable the rest
  }
  if (re.test(command)) {
    process.stderr.write(
      `Blocked by the orchestrator denylist (pattern: ${p}). This command is forbidden for every agent — ` +
        `do not retry it or work around it; solve the task another way.\n`,
    );
    process.exit(2);
  }
}
process.exit(0);
