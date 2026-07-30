/**
 * Command denylist / allowlist — enforced in the DRIVER, not in the prompt.
 * A prompt-only "please don't run rm -rf" is not a control (see agents/skills/security.md).
 *
 * Patterns are loaded from agents/manifest.json.denylist; roles additionally carry a
 * commandAllow list. `guardCommand` decides whether a command an agent proposed may run.
 */

export interface DenyRule {
  pattern: string;
  regex: RegExp;
}

export interface GuardVerdict {
  allowed: boolean;
  reason?: string;
  /** The denylist pattern that matched, if denied by the denylist. */
  matched?: string;
}

/** Compile raw regex strings (from the manifest) into DenyRules, skipping invalid ones. */
export function compileDenylist(patterns: string[]): DenyRule[] {
  const rules: DenyRule[] = [];
  for (const p of patterns) {
    try {
      rules.push({ pattern: p, regex: new RegExp(p, "i") });
    } catch {
      // A malformed pattern must not silently disable protection for others.
      // Skip it but keep the rest; caller may log this.
    }
  }
  return rules;
}

/** First segment of a command line, lowercased (the executable). */
function commandHead(cmd: string): string {
  const m = cmd.trim().match(/^"?([^\s"]+)"?/);
  const head = (m?.[1] ?? "").toLowerCase();
  // strip a path prefix: /usr/bin/npm -> npm, C:\\tools\\git.exe -> git
  const base = head.split(/[\\/]/).pop() ?? head;
  return base.replace(/\.(exe|cmd|bat|ps1)$/i, "");
}

/**
 * Decide if a proposed command may run.
 * Deny-by-default philosophy:
 *   1. Denylist match  → denied (highest priority, applies to all roles).
 *   2. allowList given → the command head must be in it, else denied.
 *   3. no allowList    → allowed (only the denylist gates it).
 */
export function guardCommand(
  cmd: string,
  rules: DenyRule[],
  allowList?: string[],
): GuardVerdict {
  const hit = rules.find((r) => r.regex.test(cmd));
  if (hit) {
    return { allowed: false, reason: "denylisted", matched: hit.pattern };
  }
  if (allowList && allowList.length > 0) {
    const head = commandHead(cmd);
    if (!allowList.map((a) => a.toLowerCase()).includes(head)) {
      return { allowed: false, reason: `not in allowlist (head="${head}")` };
    }
  }
  return { allowed: true };
}
