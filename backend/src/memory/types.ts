/**
 * Agent memory: what the project knows, and what happened while building it.
 *
 * Two layers, deliberately:
 *  - **semantic** — facts as edges of a bi-temporal knowledge graph
 *    (`subject —predicate→ object`). Every fact carries both time axes: *valid time*
 *    (when it was true of the world) and *transaction time* (when we learned it, and
 *    when we stopped believing it). A contradicted fact is **invalidated, never
 *    deleted** — "the repo used vitest until task 7, then jest" stays answerable.
 *  - **episodic** — what a run actually did and how it went, for "have we tried this
 *    before, and what broke last time".
 *
 * Retrieval is hybrid: lexical (Postgres full-text) + graph expansion around the
 * matched entities + optional vector search (Qdrant, local embeddings).
 */

export interface FactInput {
  subject: string;
  predicate: string;
  /** The object as text; also becomes an entity when `objectType` is given. */
  object: string;
  subjectType?: string;
  objectType?: string;
  confidence?: number;
  /** When this became true in the world (defaults to now). */
  validFrom?: string;
}

export interface EpisodeInput {
  title: string;
  summary: string;
  outcome?: string;
}

export interface RememberInput {
  projectId: string;
  taskId?: string | null;
  runId?: string | null;
  facts?: FactInput[];
  episode?: EpisodeInput;
}

export interface RecalledFact {
  id: string;
  statement: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  recordedAt: string;
  validFrom: string;
  validTo: string | null;
  invalidatedAt: string | null;
  /** How it was found: lexical rank, vector similarity, or graph expansion. */
  via: "lexical" | "vector" | "graph";
  score: number;
}

export interface RecalledEpisode {
  id: string;
  title: string;
  summary: string;
  outcome: string | null;
  occurredAt: string;
  via: "lexical" | "vector";
  score: number;
}

export interface RecallOptions {
  limitFacts?: number;
  limitEpisodes?: number;
  /**
   * Bi-temporal query: what the project believed at this instant. Omit for "now".
   * (`recordedAt <= asOf` and not yet invalidated at that time.)
   */
  asOf?: string;
}

export interface RecallResult {
  facts: RecalledFact[];
  episodes: RecalledEpisode[];
}

export interface MemoryPort {
  remember(input: RememberInput): Promise<void>;
  recall(projectId: string, query: string, opts?: RecallOptions): Promise<RecallResult>;
  /** Free resources (vector client, model). */
  close(): Promise<void>;
  /** Human-readable mode, for logs and the run transcript. */
  readonly kind: string;
}

/** Memory that remembers nothing — the default when STORE=memory or MEMORY=off. */
export class NullMemory implements MemoryPort {
  readonly kind = "off";
  async remember(): Promise<void> {}
  async recall(): Promise<RecallResult> {
    return { facts: [], episodes: [] };
  }
  async close(): Promise<void> {}
}

const MAX_BLOCK_CHARS = 2_500;

/**
 * Render recalled memory for an agent prompt. Bounded on purpose: memory that eats the
 * context window costs more than it saves, and a stale fact stated too confidently is
 * worse than no fact — hence the "verify before relying" line.
 */
export function renderMemory(recall: RecallResult): string {
  if (!recall.facts.length && !recall.episodes.length) return "";
  const lines: string[] = ["## Project memory", ""];
  if (recall.facts.length) {
    lines.push("What this project already knows (may be stale — verify before relying on it):");
    for (const f of recall.facts) lines.push(`- ${f.statement}`);
    lines.push("");
  }
  if (recall.episodes.length) {
    lines.push("What happened before:");
    for (const e of recall.episodes) {
      lines.push(`- ${e.title}${e.outcome ? ` → ${e.outcome}` : ""}: ${e.summary}`);
    }
  }
  const text = lines.join("\n");
  return text.length > MAX_BLOCK_CHARS ? `${text.slice(0, MAX_BLOCK_CHARS)}\n…` : text;
}
