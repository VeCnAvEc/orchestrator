import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Grant } from "./credentials.service";
import { SecretValue } from "../common/redact";

/**
 * Turn the credentials granted to a run into an environment the agent process can use —
 * and into the list of values that must be scrubbed from everything that run produces.
 *
 * Two shapes:
 *  - `env`  → an environment variable (GITHUB_TOKEN, NPM_TOKEN, a test database URL…).
 *  - `ssh`  → either a path to a key already on disk, or the key material itself. Key
 *    material is written to a 0600 file in a private temp dir, **outside the worktree**
 *    so it can never be committed, and deleted when the run ends. Git is pointed at it
 *    with GIT_SSH_COMMAND rather than by touching the user's ~/.ssh/config.
 *
 * Nothing here writes a secret into the repository, and nothing returns one to the API.
 */

export interface MaterializedCredentials {
  /** Extra environment for the agent process. */
  env: NodeJS.ProcessEnv;
  /** Values to redact from transcripts, gate output, feedback and memory. */
  secrets: SecretValue[];
  /** Names only — safe to log and to show in the run transcript. */
  names: string[];
  /** Remove temporary key files. Always call it, even when the run failed. */
  cleanup(): Promise<void>;
}

/** The denylist pattern that blocks pushing; exempted per project when push is allowed. */
export const PUSH_PATTERN = "git\\s+push";

const looksLikeKeyMaterial = (v: string): boolean => /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(v);
const expandHome = (p: string): string => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

export async function materializeGrants(
  grants: Grant[],
  opts: { allowPush?: boolean } = {},
): Promise<MaterializedCredentials> {
  const env: NodeJS.ProcessEnv = {};
  const secrets: SecretValue[] = [];
  const names: string[] = [];
  const sshKeyPaths: string[] = [];
  let tempDir: string | null = null;

  for (const grant of grants) {
    names.push(grant.name);
    if (grant.kind === "ssh") {
      const value = grant.value.trim();
      if (looksLikeKeyMaterial(value)) {
        tempDir ??= await mkdtemp(join(tmpdir(), "bos-key-"));
        const keyPath = join(tempDir, `${grant.name.replace(/[^\w.-]/g, "_")}.key`);
        await writeFile(keyPath, value.endsWith("\n") ? value : `${value}\n`, { mode: 0o600 });
        await chmod(keyPath, 0o600);
        sshKeyPaths.push(keyPath);
        secrets.push({ name: grant.name, value });
      } else {
        sshKeyPaths.push(expandHome(value));
      }
      continue;
    }
    env[grant.name] = grant.value;
    secrets.push({ name: grant.name, value: grant.value });
  }

  if (sshKeyPaths.length) {
    // IdentitiesOnly stops ssh from trying every key in the agent; accept-new avoids an
    // interactive host-key prompt in a headless run without disabling checking outright.
    const identities = sshKeyPaths.map((p) => `-i ${JSON.stringify(p)}`).join(" ");
    env.GIT_SSH_COMMAND = `ssh ${identities} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
  }

  if (opts.allowPush) {
    // Read by the PreToolUse hook, which the CLI spawns with the agent process's
    // environment — an agent exporting this in its own shell does not affect it.
    env.BOS_DENYLIST_EXEMPT = PUSH_PATTERN;
  }

  return {
    env,
    secrets,
    names,
    async cleanup() {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
      tempDir = null;
    },
  };
}
