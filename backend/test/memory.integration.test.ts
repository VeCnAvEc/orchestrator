import { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Event, Project, Run, Task } from "../src/entities";
import { InitialSchema1730000000000 } from "../src/migrations/1730000000000-InitialSchema";
import { BrownfieldAndMemory1730000100000 } from "../src/migrations/1730000100000-BrownfieldAndMemory";
import { TypeOrmStore } from "../src/api/store/typeorm-store";
import { LocalEmbedder, PgMemory, QdrantClient, attemptMemory, renderMemory } from "../src/memory";
import { loadConfig } from "../src/common/env";

/**
 * Agent memory against the real stack: Postgres for the bi-temporal graph, Qdrant +
 * locally computed embeddings for vector recall. Both are skipped when the service
 * isn't up, so `npm test` stays green on a bare machine.
 */
const config = loadConfig();

let ds: DataSource | null = null;
let store: TypeOrmStore | null = null;
let qdrantUp = false;
const created: string[] = [];

async function project(name: string) {
  const p = await store!.createProject(name, "spec", 0);
  created.push(p.id);
  return p;
}

beforeAll(async () => {
  const candidate = new DataSource({
    type: "postgres",
    url: config.databaseUrl,
    entities: [Project, Task, Run, Event],
    migrations: [InitialSchema1730000000000, BrownfieldAndMemory1730000100000],
    migrationsRun: true,
    synchronize: false,
    logging: false,
    connectTimeoutMS: 2000,
  });
  try {
    await candidate.initialize();
    ds = candidate;
    store = new TypeOrmStore(candidate);
  } catch {
    ds = null;
  }
  qdrantUp = await new QdrantClient(config.qdrantUrl).healthy();
}, 60_000);

afterAll(async () => {
  if (ds?.isInitialized) {
    for (const id of created) {
      await ds.query(`DELETE FROM "project" WHERE id = $1`, [id]).catch(() => undefined);
    }
    await ds.destroy();
  }
});

describe("PgMemory — bi-temporal knowledge graph", () => {
  it("recalls facts lexically and keeps them scoped to the project", async (ctx) => {
    if (!ds) return ctx.skip();
    const memory = new PgMemory(ds);
    const a = await project("memory-a");
    const b = await project("memory-b");

    await memory.remember({
      projectId: a.id,
      facts: [
        { subject: "src/slugify.js", subjectType: "file", predicate: "was implemented by task", object: "Slugify core" },
        { subject: "repo", predicate: "defines npm script", object: "test" },
      ],
      episode: { title: "Slugify core — attempt 1", summary: "Implemented slugify and committed.", outcome: "merged" },
    });
    await memory.remember({
      projectId: b.id,
      facts: [{ subject: "src/other.js", subjectType: "file", predicate: "was implemented by task", object: "Other" }],
    });

    const recall = await memory.recall(a.id, "change slugify behaviour");
    expect(recall.facts.map((f) => f.statement)).toContain("src/slugify.js was implemented by task Slugify core");
    // Another project's memory never leaks in.
    expect(recall.facts.some((f) => f.statement.includes("src/other.js"))).toBe(false);

    const episodes = await memory.recall(a.id, "slugify attempt");
    expect(episodes.episodes[0]?.title).toBe("Slugify core — attempt 1");
    expect(renderMemory(recall)).toMatch(/Project memory/);
  });

  it("invalidates a contradicted fact instead of deleting it, and can answer as-of", async (ctx) => {
    if (!ds) return ctx.skip();
    const memory = new PgMemory(ds);
    const p = await project("memory-temporal");

    await memory.remember({
      projectId: p.id,
      facts: [{ subject: "repo", predicate: "uses test runner", object: "vitest" }],
    });
    const between = new Date().toISOString();
    await new Promise((r) => setTimeout(r, 10));
    await memory.remember({
      projectId: p.id,
      facts: [{ subject: "repo", predicate: "uses test runner", object: "jest" }],
    });

    // Now: only the current belief.
    const now = await memory.recall(p.id, "test runner");
    const runners = now.facts.filter((f) => f.predicate === "uses test runner");
    expect(runners).toHaveLength(1);
    expect(runners[0].object).toBe("jest");

    // Then: what the project believed before the change — the old fact is still there.
    const past = await memory.recall(p.id, "test runner", { asOf: between });
    const pastRunners = past.facts.filter((f) => f.predicate === "uses test runner");
    expect(pastRunners).toHaveLength(1);
    expect(pastRunners[0].object).toBe("vitest");

    // The invalidated row survives with both time axes filled in.
    const rows = (await ds.query(
      `SELECT "objectText", "validTo", "invalidatedAt" FROM "memory_fact"
        WHERE "projectId" = $1 AND "predicate" = 'uses test runner' ORDER BY "recordedAt"`,
      [p.id],
    )) as Array<{ objectText: string; validTo: Date | null; invalidatedAt: Date | null }>;
    expect(rows).toHaveLength(2);
    expect(rows[0].objectText).toBe("vitest");
    expect(rows[0].validTo).not.toBeNull();
    expect(rows[0].invalidatedAt).not.toBeNull();
    expect(rows[1].invalidatedAt).toBeNull();
  });

  it("re-asserting the same fact does not duplicate it", async (ctx) => {
    if (!ds) return ctx.skip();
    const memory = new PgMemory(ds);
    const p = await project("memory-idempotent");
    const fact = { subject: "repo", predicate: "defines npm script", object: "build" };
    await memory.remember({ projectId: p.id, facts: [fact] });
    await memory.remember({ projectId: p.id, facts: [fact] });

    const rows = (await ds.query(`SELECT count(*)::int AS n FROM "memory_fact" WHERE "projectId" = $1`, [
      p.id,
    ])) as Array<{ n: number }>;
    expect(rows[0].n).toBe(1);
  });

  it("expands one hop out from a matched entity", async (ctx) => {
    if (!ds) return ctx.skip();
    const memory = new PgMemory(ds);
    const p = await project("memory-graph");
    await memory.remember({
      projectId: p.id,
      facts: [
        { subject: "src/parser.js", subjectType: "file", predicate: "was implemented by task", object: "Parser" },
        { subject: "src/parser.js", subjectType: "file", predicate: "is covered by", object: "test/parser.test.js" },
        { subject: "src/parser.js", subjectType: "file", predicate: "exports", object: "parse()" },
      ],
    });

    const recall = await memory.recall(p.id, "parser.js");
    // The lexical hit drags the neighbourhood of the same entity along with it.
    expect(recall.facts.length).toBeGreaterThanOrEqual(3);
    expect(recall.facts.map((f) => f.predicate)).toContain("is covered by");
  });
});

describe("Hybrid recall — Qdrant + local embeddings", () => {
  it("finds a fact by meaning when no words overlap", async (ctx) => {
    if (!ds || !qdrantUp) return ctx.skip();
    const memory = new PgMemory(ds, {
      client: new QdrantClient(config.qdrantUrl),
      embedder: new LocalEmbedder(config.embeddingModel),
      collection: "bos_memory_test",
    });
    const p = await project("memory-vectors");

    await memory.remember({
      projectId: p.id,
      facts: [
        { subject: "src/auth.js", subjectType: "file", predicate: "handles", object: "login and session cookies" },
        { subject: "src/colors.js", subjectType: "file", predicate: "handles", object: "palette conversion" },
      ],
    });

    // No shared words with the stored statement — lexical alone finds nothing.
    const lexicalOnly = await new PgMemory(ds).recall(p.id, "user sign-in");
    expect(lexicalOnly.facts).toHaveLength(0);

    const hybrid = await memory.recall(p.id, "user sign-in");
    expect(hybrid.facts.map((f) => f.statement).join(" ")).toMatch(/auth\.js/);
    expect(hybrid.facts[0].via).toBe("vector");
    await memory.close();
  }, 120_000);
});

describe("attemptMemory — evidence, not self-report", () => {
  it("turns a merged attempt into file facts and an episode", () => {
    const { facts, episode } = attemptMemory({
      task: { id: "t1", title: "Slugify core", role: "backend" },
      attempt: 1,
      merged: true,
      outcome: "ok",
      decision: { action: "merge", reason: "gate passed" },
      gate: { passed: true, stages: [{ name: "test", passed: true, exitCode: 0, durationMs: 5, output: "" }], feedback: "" },
      changedFiles: ["src/slugify.js", "test/slugify.test.js"],
      repoScripts: ["test"],
      costUsd: 0.12,
      numTurns: 4,
    });

    expect(facts.map((f) => f.subject)).toContain("src/slugify.js");
    expect(facts.some((f) => f.predicate === "defines npm script" && f.object === "test")).toBe(true);
    expect(episode.outcome).toBe("merged");
    expect(episode.summary).toMatch(/test=green/);
  });

  it("records the red stage of a failed attempt so the retry knows what broke", () => {
    const { facts, episode } = attemptMemory({
      task: { id: "t2", title: "Deals board", role: "frontend" },
      attempt: 2,
      merged: false,
      outcome: "ok",
      decision: { action: "retry", reason: "gate failed" },
      gate: {
        passed: false,
        stages: [
          { name: "committed", passed: true, exitCode: 0, durationMs: 2, output: "" },
          { name: "test", passed: false, exitCode: 1, durationMs: 900, output: "FAIL empty-state crashes" },
        ],
        feedback: "Gate failed at test",
      },
      costUsd: 0.2,
      numTurns: 9,
    });

    expect(facts[0]).toMatchObject({ predicate: "last failed at gate stage", object: "test" });
    expect(episode.outcome).toBe("retry");
    expect(episode.summary).toMatch(/empty-state crashes/);
  });
});
