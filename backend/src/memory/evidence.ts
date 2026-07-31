import { GateResult } from "../engine/gate";
import { EpisodeInput, FactInput } from "./types";

/**
 * Turn one finished attempt into memory — **from evidence, not from the agent's
 * self-report**. Everything written here is something the orchestrator observed:
 * which files the merge actually landed, which gate stage went red, what the policy
 * decided, what it cost. An agent claiming "I refactored the parser" never becomes a
 * fact; the diff that merged does.
 *
 * Facts are the durable, reusable half ("`src/slugify.js` was implemented by task X",
 * "repo defines npm script `test`"); episodes are the narrative half ("attempt 2 of
 * task X failed at the test stage because …"), which is what saves the next agent from
 * repeating a dead end.
 */

export interface AttemptEvidence {
  task: { id: string; title: string; role: string };
  attempt: number;
  merged: boolean;
  outcome: string;
  decision: { action: string; reason: string };
  gate: GateResult | null;
  /** Files the task's branch changed (computed from git before the merge). */
  changedFiles?: string[];
  /** npm scripts the target repo defines after this task (gate stages of the future). */
  repoScripts?: string[];
  costUsd: number;
  numTurns: number;
  feedback?: string;
}

const MAX_FILE_FACTS = 12;
const MAX_SUMMARY = 1200;

export function attemptMemory(ev: AttemptEvidence): { facts: FactInput[]; episode: EpisodeInput } {
  const facts: FactInput[] = [];

  if (ev.merged) {
    for (const file of (ev.changedFiles ?? []).slice(0, MAX_FILE_FACTS)) {
      facts.push({
        subject: file,
        subjectType: "file",
        predicate: "was implemented by task",
        object: ev.task.title,
        objectType: "task",
        confidence: 1,
      });
    }
    for (const script of ev.repoScripts ?? []) {
      // Re-asserted every task; the store deduplicates and invalidates on change, so
      // "the repo's test command" stays current without anyone tracking it.
      facts.push({ subject: "repo", predicate: "defines npm script", object: script, confidence: 1 });
    }
    facts.push({
      subject: ev.task.title,
      subjectType: "task",
      predicate: "was completed by role",
      object: ev.task.role,
      confidence: 1,
    });
  } else {
    const redStage = ev.gate?.stages.find((s) => !s.passed);
    if (redStage) {
      facts.push({
        subject: ev.task.title,
        subjectType: "task",
        predicate: "last failed at gate stage",
        object: redStage.name,
        confidence: 1,
      });
    }
  }

  const redStage = ev.gate?.stages.find((s) => !s.passed);
  const summaryParts = [
    `Attempt ${ev.attempt} of "${ev.task.title}" (${ev.task.role}): run ${ev.outcome}, decision ${ev.decision.action} — ${ev.decision.reason}.`,
  ];
  if (ev.gate) {
    summaryParts.push(
      `Gate: ${ev.gate.stages.map((s) => `${s.name}=${s.passed ? "green" : "RED"}`).join(" ")}.`,
    );
  }
  if (redStage?.output) summaryParts.push(`First failure:\n${redStage.output.slice(0, 600)}`);
  else if (!ev.merged && ev.feedback) summaryParts.push(ev.feedback.slice(0, 600));
  if (ev.merged && ev.changedFiles?.length) {
    summaryParts.push(`Landed: ${ev.changedFiles.slice(0, MAX_FILE_FACTS).join(", ")}.`);
  }
  summaryParts.push(`Cost $${ev.costUsd.toFixed(4)}, ${ev.numTurns} turns.`);

  return {
    facts,
    episode: {
      title: `${ev.task.title} — attempt ${ev.attempt}`,
      summary: summaryParts.join("\n").slice(0, MAX_SUMMARY),
      outcome: ev.merged ? "merged" : ev.decision.action,
    },
  };
}
