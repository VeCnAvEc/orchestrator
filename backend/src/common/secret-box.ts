import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * Envelope for secrets at rest: AES-256-GCM with a master key that lives outside the
 * database. The database only ever stores ciphertext + IV + auth tag, so a dump of it
 * (or of a backup) is not a pile of tokens.
 *
 * The master key comes from `CREDENTIALS_KEY` (base64, 32 bytes) or from the file at
 * `CREDENTIALS_KEY_FILE`. If neither is set, storing credentials is **refused** rather
 * than silently downgraded to plaintext — a secret store you can't trust is worse than
 * no secret store.
 *
 *   openssl rand -base64 32      # → CREDENTIALS_KEY=...
 */

const ALGO = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;

export class MissingMasterKeyError extends Error {
  constructor() {
    super(
      "credentials are disabled: set CREDENTIALS_KEY (base64, 32 bytes) or CREDENTIALS_KEY_FILE. " +
        "Generate one with: openssl rand -base64 32",
    );
  }
}

export class DecryptionError extends Error {}

export function loadMasterKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const raw = env.CREDENTIALS_KEY ?? (env.CREDENTIALS_KEY_FILE ? readKeyFile(env.CREDENTIALS_KEY_FILE) : undefined);
  if (!raw?.trim()) return null;
  const key = Buffer.from(raw.trim(), "base64");
  if (key.length !== KEY_BYTES) {
    throw new Error(`CREDENTIALS_KEY must decode to ${KEY_BYTES} bytes (got ${key.length})`);
  }
  return key;
}

function readKeyFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** The stored shape: everything needed to decrypt, none of it secret on its own. */
export interface SealedSecret {
  ciphertext: string; // base64
  iv: string; // base64
  tag: string; // base64
}

export class SecretBox {
  constructor(private readonly key: Buffer) {}

  /** Build from the environment, or null when no master key is configured. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): SecretBox | null {
    const key = loadMasterKey(env);
    return key ? new SecretBox(key) : null;
  }

  seal(plaintext: string): SealedSecret {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGO, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return {
      ciphertext: ciphertext.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
    };
  }

  open(sealed: SealedSecret): string {
    try {
      const decipher = createDecipheriv(ALGO, this.key, Buffer.from(sealed.iv, "base64"));
      decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      // Wrong key or tampered ciphertext — GCM cannot tell you which, by design.
      throw new DecryptionError(
        "could not decrypt a stored credential: wrong CREDENTIALS_KEY, or the value was tampered with",
      );
    }
  }

  /** Constant-time equality, for comparing a key fingerprint without leaking timing. */
  static sameKey(a: Buffer, b: Buffer): boolean {
    return a.length === b.length && timingSafeEqual(a, b);
  }
}

/**
 * What the UI is allowed to see: enough to recognize a value, never enough to use it.
 * Short secrets are masked entirely — showing "4 of 6 characters" is not a hint, it's
 * most of the secret.
 */
export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`;
}
