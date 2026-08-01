/**
 * The "human-required" lane (#14).
 *
 * Some steps an AI simply cannot perform: creating a bot and obtaining its token,
 * getting developer access on a vendor portal, requesting an app review, verifying a
 * domain, adding a payment method, completing an OAuth consent screen. Looping an agent
 * on those burns money and ends in a failure that is not the agent's fault.
 *
 * So a task can be **parked for a human** instead: the planner may flag it up front, and
 * an agent that hits such a wall mid-run escalates by printing a `needs-human` block as
 * its final answer. The task then carries the instructions a human needs — what to do,
 * where, and what to paste back — and its dependents wait rather than fail.
 */

/** What a human must do before this task (and whatever depends on it) can continue. */
export interface HumanRequest {
  /** One line: the thing only a human can do ("create a Telegram bot and get its token"). */
  what: string;
  /** Where to do it — the portal/console URL. */
  url?: string;
  /** The credential to paste back, by name (flows into the credentials store). */
  credentialName?: string;
  /** Step-by-step instructions, as concrete as the agent can make them. */
  instructions?: string;
  /** Who parked the task. */
  raisedBy: "planner" | "agent" | "human";
  raisedAt: string;
}

/**
 * The escalation protocol every agent is told about in its prompt: a fenced
 * ` ```needs-human ` block whose body is a JSON object, printed as the FINAL answer.
 * A fence is used rather than a bare sentence because it is unambiguous to parse and
 * impossible to trigger by accident while merely discussing credentials.
 */
export const NEEDS_HUMAN_FENCE = "needs-human";

const FENCE_RE = /```needs[-_]human\s*([\s\S]*?)```/i;

const str = (v: unknown, max = 2_000): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t.slice(0, max) : undefined;
};

/**
 * Parse an agent's escalation out of its final text. Returns null when there is none —
 * a malformed block is also null: an agent must not be able to park a task by accident.
 */
export function parseHumanRequest(text: string | undefined | null, at = new Date()): HumanRequest | null {
  if (!text) return null;
  const m = FENCE_RE.exec(text);
  if (!m) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(m[1].trim());
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const what = str(o.what ?? o.title ?? o.summary, 500);
  if (!what) return null; // "what" is the whole point — without it there is nothing to ask
  return {
    what,
    url: str(o.url ?? o.where, 500),
    credentialName: str(o.credential ?? o.credentialName, 120),
    instructions: str(o.instructions ?? o.how, 4_000),
    raisedBy: "agent",
    raisedAt: at.toISOString(),
  };
}

/** Normalize a planner-supplied human block into a HumanRequest (null when absent). */
export function plannedHumanRequest(raw: unknown, at = new Date()): HumanRequest | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const what = str(o.what ?? o.title ?? o.summary, 500);
  if (!what) return null;
  return {
    what,
    url: str(o.url ?? o.where, 500),
    credentialName: str(o.credential ?? o.credentialName, 120),
    instructions: str(o.instructions ?? o.how, 4_000),
    raisedBy: "planner",
    raisedAt: at.toISOString(),
  };
}

/** The protocol text every real-run prompt carries, so any role can escalate. */
export function escalationContract(): string {
  return [
    "## If only a human can do it",
    "",
    "Some steps no agent can perform: obtaining a bot token or API key, getting developer",
    "access on a vendor portal, an app review, verifying a domain, adding a payment method,",
    "completing an OAuth consent screen. Do NOT fake, stub or loop on those.",
    "",
    "Commit whatever you CAN finish, then end your final answer with exactly this block:",
    "",
    "```needs-human",
    '{ "what": "one line — the thing only a human can do",',
    '  "url": "where to do it",',
    '  "credential": "NAME_TO_PASTE_BACK",',
    '  "instructions": "numbered steps, concrete enough to follow without you" }',
    "```",
    "",
    "The task is then parked for the operator instead of failing, it costs you no retries,",
    "and it resumes from your branch once the human hands the credential back.",
  ].join("\n");
}
