/**
 * Secret redaction for everything a run produces.
 *
 * The moment an agent gets a token, that token can end up in the transcript we persist
 * and stream to the browser, in gate output, in retry feedback, and in memory. Those
 * are exactly the artifacts we keep forever — so every one of them goes through a
 * redactor built from the values granted to that run.
 *
 * Two nets:
 *  1. exact values that were handed out (plus their obvious encodings),
 *  2. a shape-based pass for well-known token formats, which catches a secret the agent
 *     minted itself (e.g. `gh auth token`) and that we therefore never stored.
 */

const SHAPES: Array<{ name: string; re: RegExp }> = [
  { name: "github-token", re: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g },
  { name: "github-pat", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  // Most specific first: `sk-ant-…` also matches the generic `sk-…` rule below.
  { name: "anthropic-key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { name: "openai-key", re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: "slack-token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "aws-key-id", re: /\bAKIA[0-9A-Z]{16}\b/g },
  { name: "private-key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { name: "bearer", re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g },
  // A URL with inline credentials: https://user:token@host/...
  { name: "url-credentials", re: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi },
];

/** A secret to hide, and the label shown in its place. */
export interface SecretValue {
  name: string;
  value: string;
}

export type Redactor = (text: string) => string;

const MIN_LENGTH = 6; // never redact something so short it would mangle normal text

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Variants of a secret that can appear in output even though the agent was handed the
 * raw value: JSON-escaped, URL-encoded, base64 (e.g. a Basic auth header).
 */
function variants(value: string): string[] {
  const out = new Set<string>([value]);
  try {
    out.add(encodeURIComponent(value));
  } catch {
    /* ignore */
  }
  out.add(JSON.stringify(value).slice(1, -1));
  if (value.length >= 8) out.add(Buffer.from(value, "utf8").toString("base64").replace(/=+$/, ""));
  return [...out].filter((v) => v.length >= MIN_LENGTH);
}

/**
 * Build a redactor for the given secrets. Always applies the shape-based pass, so it is
 * useful even when nothing was granted.
 */
export function makeRedactor(secrets: SecretValue[] = []): Redactor {
  const rules: Array<{ re: RegExp; label: string }> = [];
  // Longest first: a token that contains another token must be replaced first.
  const sorted = [...secrets]
    .filter((s) => s.value && s.value.trim().length >= MIN_LENGTH)
    .sort((a, b) => b.value.length - a.value.length);

  for (const secret of sorted) {
    for (const variant of variants(secret.value.trim())) {
      rules.push({ re: new RegExp(escapeRegExp(variant), "g"), label: `[redacted:${secret.name}]` });
    }
  }

  return (text: string): string => {
    if (!text) return text;
    let out = text;
    for (const rule of rules) out = out.replace(rule.re, rule.label);
    for (const shape of SHAPES) {
      out = out.replace(shape.re, (match, prefix?: string) =>
        shape.name === "url-credentials" ? `${prefix}[redacted:credentials]@` : `[redacted:${shape.name}]`,
      );
    }
    return out;
  };
}

/** Apply a redactor to every string inside a JSON-ish payload (transcript events). */
export function redactDeep<T>(value: T, redact: Redactor): T {
  if (typeof value === "string") return redact(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, redact);
    return out as unknown as T;
  }
  return value;
}
