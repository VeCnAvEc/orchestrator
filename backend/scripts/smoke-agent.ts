import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgent, RealGate, RealWorktree } from "../src/api/orchestrator/claude-runner";
import { ensureProjectRepo } from "../src/api/orchestrator/workspace";
import { executeTask } from "../src/engine/supervisor";
import { roleProfile } from "../src/common/manifest";
import { loadConfig } from "../src/common/env";
import { AgentRole } from "../src/entities/enums";

/**
 * One real `claude` CLI run through the whole production path (worktree → agent →
 * gate → merge) in a throwaway repo. Use it to verify the subscription, the role
 * prompt/tool wiring and telemetry before pointing the orchestrator at a real spec.
 *
 *   npm run smoke:agent
 *
 * It spends a few cents of the subscription and prints exactly what it cost.
 */
async function main() {
  const config = loadConfig();
  const workspace = await mkdtemp(join(tmpdir(), "bos-smoke-"));
  const repoDir = await ensureProjectRepo(workspace, "smoke", "Smoke", "smoke test of the real agent path");
  const profile = roleProfile(AgentRole.Backend, { budgets: config.budgets, defaultModel: config.defaultModel });

  console.log(`model=${profile.model} tools=${profile.tools.join(",")} maxTurns=${profile.budgets.maxTurns}`);
  console.log(`repo: ${repoDir}`);

  const started = Date.now();
  const res = await executeTask({
    task: { id: "smoke-1", role: "backend", priorAttempts: 0 },
    prompt: [
      "Create a single file `hello.js` that exports a function `hello(name)` returning `Hello, <name>!`.",
      "No dependencies, no package.json, no tests.",
      "Then commit it (git add -A && git commit -m 'feat: hello').",
    ].join(" "),
    model: profile.model,
    budgets: { ...profile.budgets, maxTurns: 12, maxMinutesPerRun: 5 },
    taskSpentUsd: 0,
    projectSpentUsd: 0,
    projectBudgetUsd: 3,
    ports: {
      agent: new ClaudeAgent({
        model: profile.model,
        systemPrompt: profile.systemPrompt,
        tools: profile.tools,
        onEvent: (e) => console.log(`  · ${e.type ?? "event"}${e.subtype ? `/${e.subtype}` : ""}`),
      }),
      gate: new RealGate("main"),
      worktree: new RealWorktree(repoDir, "main"),
    },
  });

  const t = res.telemetry;
  console.log(`\noutcome=${t.outcome} turns=${t.numTurns} wall=${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`cost=$${t.costUsd.toFixed(4)} tokens in/out=${t.usage.inputTokens}/${t.usage.outputTokens}`);
  console.log(`gate: ${res.gate?.stages.map((s) => `${s.name}=${s.passed ? "green" : "RED"}`).join(" ") ?? "not run"}`);
  console.log(`decision=${res.decision.action} (${res.decision.reason}) merged=${res.merged}`);
  if (!res.merged) console.log(`feedback:\n${res.feedback.slice(0, 800)}`);
  console.log(`files on main: ${(await readdir(repoDir)).join(", ")}`);

  await rm(workspace, { recursive: true, force: true });
}

void main();
