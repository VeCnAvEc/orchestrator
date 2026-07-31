import { DataSource } from "typeorm";
import { Embedder } from "./embedder";
import { projectFilter, QdrantClient } from "./qdrant";
import {
  EpisodeInput,
  FactInput,
  MemoryPort,
  RecallOptions,
  RecallResult,
  RecalledEpisode,
  RecalledFact,
  RememberInput,
} from "./types";

/**
 * Postgres-backed agent memory: a bi-temporal knowledge graph plus an episodic log,
 * with optional vector recall through Qdrant.
 *
 * Writes are conservative: a new fact about the same `(subject, predicate)` with a
 * different object **invalidates** the previous one (sets `validTo` + `invalidatedAt`)
 * instead of overwriting it, so history stays queryable — `recall({ asOf })` answers
 * "what did this project believe back then", which is the whole point of storing both
 * time axes.
 *
 * Reads fuse three signals: Postgres full-text rank, vector similarity, and one hop of
 * graph expansion around whatever entities matched. Fusion is reciprocal rank, so a
 * result that both retrievers like wins without either score dominating.
 */

const RRF_K = 60;
const COLLECTION = "bos_memory";

interface FactRow {
  id: string;
  statement: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number | string;
  recordedAt: Date | string;
  validFrom: Date | string;
  validTo: Date | string | null;
  invalidatedAt: Date | string | null;
  subjectId: string;
}

interface EpisodeRow {
  id: string;
  title: string;
  summary: string;
  outcome: string | null;
  occurredAt: Date | string;
}

const iso = (d: Date | string | null): string | null =>
  d === null ? null : typeof d === "string" ? d : d.toISOString();

/** Rows come back as `[rows]` or `rows` depending on the driver/statement. */
function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result) && Array.isArray(result[0])) return result[0] as T[];
  return (result ?? []) as T[];
}

export interface PgMemoryVectors {
  client: QdrantClient;
  embedder: Embedder;
  collection?: string;
}

export class PgMemory implements MemoryPort {
  readonly kind: string;
  private readonly collection: string;
  private vectorsReady: Promise<boolean> | null = null;

  constructor(
    private readonly ds: DataSource,
    private readonly vectors?: PgMemoryVectors,
  ) {
    this.collection = vectors?.collection ?? COLLECTION;
    this.kind = vectors ? `postgres+qdrant(${vectors.embedder.model})` : "postgres";
  }

  // ── vector index plumbing ─────────────────────────────────

  /** Vectors are best-effort: if Qdrant is down, recall silently degrades to lexical. */
  private async ensureVectors(): Promise<boolean> {
    if (!this.vectors) return false;
    if (!this.vectorsReady) {
      this.vectorsReady = (async () => {
        if (!(await this.vectors!.client.healthy())) return false;
        await this.vectors!.client.ensureCollection(this.collection, this.vectors!.embedder.dims);
        return true;
      })().catch(() => false);
    }
    return this.vectorsReady;
  }

  private async index(
    points: Array<{ id: string; text: string; kind: "fact" | "episode"; projectId: string }>,
  ): Promise<void> {
    if (!points.length || !(await this.ensureVectors())) return;
    const embeddings = await this.vectors!.embedder.embed(points.map((p) => p.text));
    await this.vectors!.client.upsert(
      this.collection,
      points.map((p, i) => ({
        id: p.id,
        vector: embeddings[i],
        payload: { projectId: p.projectId, kind: p.kind, text: p.text },
      })),
    );
  }

  // ── writing ───────────────────────────────────────────────

  async remember(input: RememberInput): Promise<void> {
    const points: Array<{ id: string; text: string; kind: "fact" | "episode"; projectId: string }> = [];

    for (const fact of input.facts ?? []) {
      const id = await this.writeFact(input, fact);
      if (id) points.push({ id, text: statementOf(fact), kind: "fact", projectId: input.projectId });
    }
    if (input.episode) {
      const id = await this.writeEpisode(input, input.episode);
      if (id) {
        points.push({
          id,
          text: `${input.episode.title}\n${input.episode.summary}`,
          kind: "episode",
          projectId: input.projectId,
        });
      }
    }
    // Indexing must never break a run: a task is not failed because Qdrant blinked.
    await this.index(points).catch(() => undefined);
  }

  private async entityId(projectId: string, name: string, type = "thing"): Promise<string> {
    const rows = rowsOf<{ id: string }>(
      await this.ds.query(
        `INSERT INTO "memory_entity" ("projectId", "name", "type")
         VALUES ($1, $2, $3)
         ON CONFLICT ("projectId", "name") DO UPDATE SET "type" = EXCLUDED."type"
         RETURNING "id"`,
        [projectId, name.slice(0, 200), type],
      ),
    );
    return rows[0].id;
  }

  private async writeFact(input: RememberInput, fact: FactInput): Promise<string | null> {
    const subject = fact.subject.trim();
    const predicate = fact.predicate.trim();
    const object = fact.object.trim();
    if (!subject || !predicate || !object) return null;

    const subjectId = await this.entityId(input.projectId, subject, fact.subjectType ?? "thing");
    const objectId = fact.objectType
      ? await this.entityId(input.projectId, object, fact.objectType)
      : null;
    const validFrom = fact.validFrom ?? new Date().toISOString();

    // Same subject+predicate, different object → the old belief stops being current.
    await this.ds.query(
      `UPDATE "memory_fact"
          SET "validTo" = $4, "invalidatedAt" = now()
        WHERE "projectId" = $1 AND "subjectId" = $2 AND "predicate" = $3
          AND "invalidatedAt" IS NULL AND "objectText" <> $5`,
      [input.projectId, subjectId, predicate, validFrom, object],
    );
    // Re-asserting the same fact is a no-op rather than a duplicate row.
    const existing = rowsOf<{ id: string }>(
      await this.ds.query(
        `SELECT "id" FROM "memory_fact"
          WHERE "projectId" = $1 AND "subjectId" = $2 AND "predicate" = $3
            AND "objectText" = $4 AND "invalidatedAt" IS NULL
          LIMIT 1`,
        [input.projectId, subjectId, predicate, object],
      ),
    );
    if (existing.length) return null;

    const rows = rowsOf<{ id: string }>(
      await this.ds.query(
        `INSERT INTO "memory_fact"
           ("projectId", "subjectId", "predicate", "objectId", "objectText", "statement",
            "confidence", "taskId", "runId", "validFrom")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING "id"`,
        [
          input.projectId,
          subjectId,
          predicate,
          objectId,
          object,
          statementOf(fact),
          fact.confidence ?? 1,
          input.taskId ?? null,
          input.runId ?? null,
          validFrom,
        ],
      ),
    );
    return rows[0]?.id ?? null;
  }

  private async writeEpisode(input: RememberInput, episode: EpisodeInput): Promise<string | null> {
    const rows = rowsOf<{ id: string }>(
      await this.ds.query(
        `INSERT INTO "memory_episode" ("projectId", "taskId", "runId", "title", "summary", "outcome")
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING "id"`,
        [
          input.projectId,
          input.taskId ?? null,
          input.runId ?? null,
          episode.title.slice(0, 300),
          episode.summary.slice(0, 4000),
          episode.outcome ?? null,
        ],
      ),
    );
    return rows[0]?.id ?? null;
  }

  // ── reading ───────────────────────────────────────────────

  async recall(projectId: string, query: string, opts: RecallOptions = {}): Promise<RecallResult> {
    const limitFacts = opts.limitFacts ?? 12;
    const limitEpisodes = opts.limitEpisodes ?? 4;
    const terms = queryTerms(query);

    const [lexicalFacts, lexicalEpisodes] = await Promise.all([
      this.lexicalFacts(projectId, terms, limitFacts, opts.asOf),
      this.lexicalEpisodes(projectId, terms, limitEpisodes, opts.asOf),
    ]);

    const vector = await this.vectorRecall(projectId, query, limitFacts, limitEpisodes, opts.asOf).catch(
      () => ({ facts: [] as FactRow[], episodes: [] as EpisodeRow[] }),
    );

    const facts = fuse(
      [lexicalFacts.map(toFact("lexical")), vector.facts.map(toFact("vector"))],
      limitFacts,
    );
    const episodes = fuse(
      [lexicalEpisodes.map(toEpisode("lexical")), vector.episodes.map(toEpisode("vector"))],
      limitEpisodes,
    );

    // One hop out from whatever matched: the other current facts about those entities.
    const graph = await this.expand(
      projectId,
      lexicalFacts.map((f) => f.subjectId),
      facts.map((f) => f.id),
      Math.max(0, limitFacts - facts.length),
      opts.asOf,
    );

    return { facts: [...facts, ...graph.map(toFact("graph"))], episodes };
  }

  /** Temporal predicate: current beliefs, or what was believed at `asOf`. */
  private temporal(alias: string, asOf?: string): { sql: string; params: string[] } {
    if (!asOf) {
      return {
        sql: `${alias}."invalidatedAt" IS NULL AND (${alias}."validTo" IS NULL OR ${alias}."validTo" > now())`,
        params: [],
      };
    }
    return {
      sql: `${alias}."recordedAt" <= $ASOF
            AND (${alias}."invalidatedAt" IS NULL OR ${alias}."invalidatedAt" > $ASOF)
            AND ${alias}."validFrom" <= $ASOF
            AND (${alias}."validTo" IS NULL OR ${alias}."validTo" > $ASOF)`,
      params: [asOf],
    };
  }

  private async lexicalFacts(
    projectId: string,
    terms: string,
    limit: number,
    asOf?: string,
  ): Promise<FactRow[]> {
    const params: unknown[] = [projectId];
    const t = this.temporal("f", asOf);
    let temporalSql = t.sql;
    if (asOf) {
      params.push(asOf);
      temporalSql = temporalSql.replaceAll("$ASOF", `$${params.length}`);
    }
    const select = `
      SELECT f."id", f."statement", e."name" AS "subject", f."predicate", f."objectText" AS "object",
             f."confidence", f."recordedAt", f."validFrom", f."validTo", f."invalidatedAt", f."subjectId"
        FROM "memory_fact" f
        JOIN "memory_entity" e ON e."id" = f."subjectId"
       WHERE f."projectId" = $1 AND ${temporalSql}`;

    if (!terms) {
      params.push(limit);
      return rowsOf<FactRow>(
        await this.ds.query(`${select} ORDER BY f."recordedAt" DESC LIMIT $${params.length}`, params),
      );
    }
    params.push(terms);
    const q = `$${params.length}`;
    params.push(limit);
    return rowsOf<FactRow>(
      await this.ds.query(
        `${select} AND f."tsv" @@ to_tsquery('simple', ${q})
         ORDER BY ts_rank(f."tsv", to_tsquery('simple', ${q})) DESC, f."recordedAt" DESC
         LIMIT $${params.length}`,
        params,
      ),
    );
  }

  private async lexicalEpisodes(
    projectId: string,
    terms: string,
    limit: number,
    asOf?: string,
  ): Promise<EpisodeRow[]> {
    const params: unknown[] = [projectId];
    let where = `e."projectId" = $1`;
    if (asOf) {
      params.push(asOf);
      where += ` AND e."recordedAt" <= $${params.length}`;
    }
    const select = `SELECT e."id", e."title", e."summary", e."outcome", e."occurredAt"
                      FROM "memory_episode" e WHERE ${where}`;
    if (!terms) {
      params.push(limit);
      return rowsOf<EpisodeRow>(
        await this.ds.query(`${select} ORDER BY e."occurredAt" DESC LIMIT $${params.length}`, params),
      );
    }
    params.push(terms);
    const q = `$${params.length}`;
    params.push(limit);
    return rowsOf<EpisodeRow>(
      await this.ds.query(
        `${select} AND e."tsv" @@ to_tsquery('simple', ${q})
         ORDER BY ts_rank(e."tsv", to_tsquery('simple', ${q})) DESC, e."occurredAt" DESC
         LIMIT $${params.length}`,
        params,
      ),
    );
  }

  /** Graph hop: other currently-valid facts about the entities that matched. */
  private async expand(
    projectId: string,
    subjectIds: string[],
    excludeIds: string[],
    limit: number,
    asOf?: string,
  ): Promise<FactRow[]> {
    const subjects = [...new Set(subjectIds)];
    if (!subjects.length || limit <= 0) return [];
    const params: unknown[] = [projectId, subjects, excludeIds.length ? excludeIds : [""]];
    const t = this.temporal("f", asOf);
    let temporalSql = t.sql;
    if (asOf) {
      params.push(asOf);
      temporalSql = temporalSql.replaceAll("$ASOF", `$${params.length}`);
    }
    params.push(limit);
    return rowsOf<FactRow>(
      await this.ds.query(
        `SELECT f."id", f."statement", e."name" AS "subject", f."predicate", f."objectText" AS "object",
                f."confidence", f."recordedAt", f."validFrom", f."validTo", f."invalidatedAt", f."subjectId"
           FROM "memory_fact" f
           JOIN "memory_entity" e ON e."id" = f."subjectId"
          WHERE f."projectId" = $1 AND f."subjectId" = ANY($2::uuid[])
            AND NOT (f."id" = ANY($3::uuid[]))
            AND ${temporalSql}
          ORDER BY f."recordedAt" DESC
          LIMIT $${params.length}`,
        params,
      ),
    );
  }

  private async vectorRecall(
    projectId: string,
    query: string,
    limitFacts: number,
    limitEpisodes: number,
    asOf?: string,
  ): Promise<{ facts: FactRow[]; episodes: EpisodeRow[] }> {
    if (!query.trim() || !(await this.ensureVectors())) return { facts: [], episodes: [] };
    const [vector] = await this.vectors!.embedder.embed([query]);
    if (!vector?.length) return { facts: [], episodes: [] };

    const hits = await this.vectors!.client.search(this.collection, vector, {
      limit: limitFacts + limitEpisodes,
      filter: projectFilter(projectId),
    });
    const factIds = hits.filter((h) => h.payload.kind === "fact").map((h) => h.id);
    const episodeIds = hits.filter((h) => h.payload.kind === "episode").map((h) => h.id);

    const [facts, episodes] = await Promise.all([
      this.factsByIds(projectId, factIds, asOf),
      this.episodesByIds(projectId, episodeIds),
    ]);
    // Preserve the vector ranking.
    const order = new Map(hits.map((h, i) => [h.id, i]));
    facts.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    episodes.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { facts, episodes };
  }

  private async factsByIds(projectId: string, ids: string[], asOf?: string): Promise<FactRow[]> {
    if (!ids.length) return [];
    const params: unknown[] = [projectId, ids];
    const t = this.temporal("f", asOf);
    let temporalSql = t.sql;
    if (asOf) {
      params.push(asOf);
      temporalSql = temporalSql.replaceAll("$ASOF", `$${params.length}`);
    }
    return rowsOf<FactRow>(
      await this.ds.query(
        `SELECT f."id", f."statement", e."name" AS "subject", f."predicate", f."objectText" AS "object",
                f."confidence", f."recordedAt", f."validFrom", f."validTo", f."invalidatedAt", f."subjectId"
           FROM "memory_fact" f
           JOIN "memory_entity" e ON e."id" = f."subjectId"
          WHERE f."projectId" = $1 AND f."id" = ANY($2::uuid[]) AND ${temporalSql}`,
        params,
      ),
    );
  }

  private async episodesByIds(projectId: string, ids: string[]): Promise<EpisodeRow[]> {
    if (!ids.length) return [];
    return rowsOf<EpisodeRow>(
      await this.ds.query(
        `SELECT "id", "title", "summary", "outcome", "occurredAt"
           FROM "memory_episode" WHERE "projectId" = $1 AND "id" = ANY($2::uuid[])`,
        [projectId, ids],
      ),
    );
  }

  async close(): Promise<void> {
    await this.vectors?.embedder.close();
  }
}

// ── helpers ─────────────────────────────────────────────────

function statementOf(fact: FactInput): string {
  return `${fact.subject.trim()} ${fact.predicate.trim()} ${fact.object.trim()}`.slice(0, 1000);
}

const toFact =
  (via: RecalledFact["via"]) =>
  (r: FactRow): RecalledFact => ({
    id: r.id,
    statement: r.statement,
    subject: r.subject,
    predicate: r.predicate,
    object: r.object,
    confidence: Number(r.confidence),
    recordedAt: iso(r.recordedAt)!,
    validFrom: iso(r.validFrom)!,
    validTo: iso(r.validTo),
    invalidatedAt: iso(r.invalidatedAt),
    via,
    score: 0,
  });

const toEpisode =
  (via: RecalledEpisode["via"]) =>
  (r: EpisodeRow): RecalledEpisode => ({
    id: r.id,
    title: r.title,
    summary: r.summary,
    outcome: r.outcome,
    occurredAt: iso(r.occurredAt)!,
    via,
    score: 0,
  });

/**
 * Reciprocal-rank fusion of several ranked lists. Rank-based on purpose: a BM25-ish
 * text rank and a cosine similarity are not on the same scale, and normalizing them
 * against each other invents precision that isn't there.
 */
function fuse<T extends { id: string; score: number }>(lists: T[][], limit: number): T[] {
  const byId = new Map<string, T>();
  for (const list of lists) {
    list.forEach((item, rank) => {
      const existing = byId.get(item.id);
      const contribution = 1 / (RRF_K + rank + 1);
      if (existing) existing.score += contribution;
      else byId.set(item.id, { ...item, score: contribution });
    });
  }
  return [...byId.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/**
 * Turn free text (a task title/description) into a tsquery: the significant words
 * OR-ed together with prefix matching, so "add slugify tests" also finds "slugify.js".
 */
export function queryTerms(text: string): string {
  const words: string[] = [];
  for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}_./-]+/u)) {
    const word = raw.replace(/^[./-]+|[./-]+$/g, "");
    if (!word) continue;
    // Both the whole token and its path/extension parts: the index stores both forms,
    // so "src/parser.js", "parser" and "parser.js" all find the same fact.
    for (const part of [word, ...word.split(/[/._-]+/)]) {
      if (part.length > 2 && !STOPWORDS.has(part)) words.push(part);
    }
  }
  return [...new Set(words)]
    .slice(0, 32)
    .map((w) => `${w.replace(/[':&|!()<>*]/g, "")}:*`)
    .filter((w) => w.length > 2)
    .join(" | ");
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "into", "from", "was", "are", "you", "your",
  "add", "use", "using", "must", "should", "when", "then", "than", "there", "here", "task",
  "make", "made", "does", "not", "but", "its", "it's", "all", "any", "can", "will",
]);
