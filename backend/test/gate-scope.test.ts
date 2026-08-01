import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandStage, runGate } from "../src/engine/gate";
import { resolveGateStages, scopable } from "../src/api/orchestrator/workspace";

/**
 * Gate speed (#12). The gate is the biggest per-attempt cost in a real run, so the test
 * stage is narrowed to the task's own diff and typecheck/lint get an incremental cache.
 * Every narrowing here has one hard rule: when it cannot be proven safe, the full
 * command runs instead. "Green" must mean exactly what it meant before.
 */

async function repoWith(scripts: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bos-gate-"));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "target", scripts }), "utf8");
  return dir;
}

const named = (stages: Awaited<ReturnType<typeof resolveGateStages>>, name: string) =>
  stages.find((s) => s.name === name) as CommandStage | undefined;

describe("deciding whether a diff can be scoped", () => {
  it("scopes an ordinary handful of source files", () => {
    expect(scopable(["src/a.ts", "src/b.ts", "src/a.test.ts"])).toBe(true);
  });

  it("refuses when a dependency or build config moved — that can affect anything", () => {
    expect(scopable(["src/a.ts", "package.json"])).toBe(false);
    expect(scopable(["package-lock.json"])).toBe(false);
    expect(scopable(["src/a.ts", "tsconfig.json"])).toBe(false);
    expect(scopable(["vitest.config.ts"])).toBe(false);
    expect(scopable(["frontend/vite.config.ts"])).toBe(false);
    expect(scopable(["test/setup.ts"])).toBe(false);
  });

  it("refuses an empty or sprawling diff — there is nothing to narrow to", () => {
    expect(scopable([])).toBe(false);
    expect(scopable(undefined)).toBe(false);
    expect(scopable(Array.from({ length: 60 }, (_, i) => `src/f${i}.ts`))).toBe(false);
  });
});

describe("resolveGateStages", () => {
  it("runs only the tests related to the diff when the runner supports it", async () => {
    const dir = await repoWith({ typecheck: "tsc --noEmit", test: "vitest run" });
    const stages = await resolveGateStages(dir, "main", { changedFiles: ["src/a.ts", "src/b.ts"] });

    const test = named(stages, "test")!;
    expect(test.command).toBe("npx");
    expect(test.args).toEqual(["vitest", "related", "--run", "--passWithNoTests", "src/a.ts", "src/b.ts"]);
    expect(test.scope).toMatch(/2 changed file/);
    // A runner that cannot select still gets its say — but a real test failure (exit 1)
    // is final, or every red attempt would pay for the full suite twice.
    expect(test.fallbackArgs).toEqual(["run", "--silent", "test"]);
    expect(test.hardFailCodes).toEqual([1]);
  });

  it("uses jest's own related-test selection", async () => {
    const dir = await repoWith({ test: "jest --ci" });
    const test = named(await resolveGateStages(dir, "main", { changedFiles: ["src/a.ts"] }), "test")!;
    expect(test.args).toEqual(["jest", "--findRelatedTests", "--passWithNoTests", "src/a.ts"]);
  });

  it("runs the whole suite when scoping is not safe or not asked for", async () => {
    const dir = await repoWith({ test: "vitest run" });
    const full = ["run", "--silent", "test"];

    // config in the diff → full
    expect(named(await resolveGateStages(dir, "main", { changedFiles: ["package.json"] }), "test")!.args).toEqual(full);
    // no diff information → full
    expect(named(await resolveGateStages(dir, "main"), "test")!.args).toEqual(full);
    // explicitly asked for the full gate (GATE_SCOPE=full) → full
    expect(
      named(await resolveGateStages(dir, "main", { changedFiles: ["src/a.ts"], scope: "full" }), "test")!.args,
    ).toEqual(full);
  });

  it("will not replace a test script that does more than run tests", async () => {
    // `&& tsc` would be silently dropped if we swapped the script for the raw runner.
    const dir = await repoWith({ test: "vitest run && node scripts/verify.js" });
    const test = named(await resolveGateStages(dir, "main", { changedFiles: ["src/a.ts"] }), "test")!;
    expect(test.command).toBe("npm");
    expect(test.args).toEqual(["run", "--silent", "test"]);
  });

  it("lets tsc and eslint remember their work between attempts", async () => {
    const dir = await repoWith({ typecheck: "tsc --noEmit", lint: "eslint src" });
    const cacheDir = join(tmpdir(), "bos-cache-x");
    const stages = await resolveGateStages(dir, "main", { cacheDir });

    const tc = named(stages, "typecheck")!;
    expect(tc.args).toContain("--incremental");
    expect(tc.args).toContain(join(cacheDir, "tsc.tsbuildinfo"));
    // A toolchain that rejects the flag must not turn an optimization into a red gate.
    expect(tc.fallbackArgs).toEqual(["run", "--silent", "typecheck"]);

    const lint = named(stages, "lint")!;
    expect(lint.args).toContain("--cache");
    expect(lint.args).toContain(join(cacheDir, "eslint"));
  });

  it("does not append flags to a script it does not recognise", async () => {
    const dir = await repoWith({ typecheck: "tsc --noEmit && npm run other", lint: "biome check ." });
    const stages = await resolveGateStages(dir, "main", { cacheDir: "/tmp/c" });
    expect(named(stages, "typecheck")!.args).toEqual(["run", "--silent", "typecheck"]);
    expect(named(stages, "lint")!.args).toEqual(["run", "--silent", "lint"]);
  });

  it("still starts with the commit check and skips stages the repo does not define", async () => {
    const dir = await repoWith({ test: "vitest run" });
    const stages = await resolveGateStages(dir, "main", { changedFiles: ["src/a.ts"] });
    expect(stages.map((s) => s.name)).toEqual(["committed", "test"]);
  });
});

describe("running a stage that carries speed flags", () => {
  const node = process.execPath;
  const stage = (over: Partial<CommandStage>): CommandStage => ({
    name: "typecheck",
    command: node,
    args: ["-e", "process.exit(2)"],
    ...over,
  });

  it("re-runs plainly when the optimized command could not run at all", async () => {
    const res = await runGate({
      cwd: process.cwd(),
      stages: [
        stage({
          args: ["-e", 'process.stderr.write("unknown option --incremental"); process.exit(2)'],
          fallbackArgs: ["-e", 'process.stdout.write("clean"); process.exit(0)'],
          scope: "incremental",
        }),
      ],
    });
    expect(res.passed).toBe(true);
    // The plain run is the authoritative one, so it does not claim to have been narrowed.
    expect(res.stages[0].scope).toBeUndefined();
  });

  it("does not re-run when the failure was the real verdict", async () => {
    const res = await runGate({
      cwd: process.cwd(),
      stages: [
        stage({
          name: "test",
          args: ["-e", 'process.stderr.write("1 failing test"); process.exit(1)'],
          fallbackArgs: ["-e", 'process.stdout.write("full suite"); process.exit(0)'],
          hardFailCodes: [1],
        }),
      ],
    });
    expect(res.passed).toBe(false);
    expect(res.feedback).toContain("1 failing test");
  });

  it("reports the scope of a stage that passed narrowed", async () => {
    const res = await runGate({
      cwd: process.cwd(),
      stages: [stage({ args: ["-e", "process.exit(0)"], scope: "tests related to 2 changed file(s)" })],
    });
    expect(res.stages[0].scope).toBe("tests related to 2 changed file(s)");
  });
});
