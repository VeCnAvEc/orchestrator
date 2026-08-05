import { describe, expect, it } from "vitest";
import { GateStage, runGate } from "../src/engine/gate";

// Cross-platform stages driven by `node -e` so we control exit codes without npm.
const pass = (name: string): GateStage => ({
  name,
  command: process.execPath,
  args: ["-e", `process.stdout.write("${name} ok"); process.exit(0)`],
});
const fail = (name: string): GateStage => ({
  name,
  command: process.execPath,
  args: ["-e", `process.stderr.write("${name} boom"); process.exit(1)`],
});

describe("runGate", () => {
  it("passes when all stages are green", async () => {
    const res = await runGate({
      cwd: process.cwd(),
      stages: [pass("typecheck"), pass("lint"), pass("test"), pass("build")],
    });
    expect(res.passed).toBe(true);
    expect(res.stages).toHaveLength(4);
    expect(res.feedback).toBe("");
  });

  it("fails fast at the first red stage and stops there", async () => {
    const res = await runGate({
      cwd: process.cwd(),
      stages: [pass("typecheck"), fail("lint"), pass("test")],
    });
    expect(res.passed).toBe(false);
    // stopped at lint → test never ran
    expect(res.stages.map((s) => s.name)).toEqual(["typecheck", "lint"]);
    expect(res.feedback).toMatch(/Gate failed at "lint"/);
    expect(res.feedback).toMatch(/boom/);
  });
});

/**
 * `npm run test --workspaces` does not stop at the first failing package: it runs them all
 * and exits non-zero at the end. So in a monorepo the failure is printed early and thousands
 * of characters of passing output follow it. Keeping the tail — which is what a rolling
 * buffer does — throws away the only part that explains anything.
 *
 * This is not hypothetical. A task was failed six times at `test`, and the feedback it got
 * read "Gate failed at test (exit 1)" followed by three packages' worth of green checkmarks.
 */
describe("a failure buried under later passing output", () => {
  // apps/api fails at the top, then three more workspaces pass, loudly.
  const monorepoTest: GateStage = {
    name: "test",
    command: process.execPath,
    args: [
      "-e",
      `console.log("> @arb/api@0.1.0 test");
       console.log(" FAIL src/settings.test.ts > masks the key");
       console.log("AssertionError: expected 'sk-live-abc' to be 'sk-***'");
       console.log("npm error workspace @arb/api@0.1.0");
       for (let i = 0; i < 400; i++) console.log(" OK src/some/passing-suite-" + i + ".test.ts (12 tests) 14ms");
       console.log(" Test Files  53 passed (53)");
       console.log("      Tests  282 passed (282)");
       process.exit(1);`,
    ],
  };

  it("keeps the failure, not just the green tail", async () => {
    const res = await runGate({ cwd: process.cwd(), stages: [monorepoTest] });
    expect(res.passed).toBe(false);

    // The thing the agent has to act on survives.
    expect(res.feedback).toMatch(/AssertionError: expected 'sk-live-abc'/);
    expect(res.feedback).toMatch(/FAIL src\/settings\.test\.ts/);
    expect(res.feedback).toMatch(/npm error workspace @arb\/api/);

    // And the tail is still there, so "which packages did run" is not lost either.
    expect(res.feedback).toMatch(/282 passed/);
  });

  it("still bounds what it keeps", async () => {
    const res = await runGate({ cwd: process.cwd(), stages: [monorepoTest] });
    const out = res.stages[0].output;
    expect(out.length).toBeLessThan(8000);
    // Of 400 passing lines only the handful that fit the tail survive — the point is that
    // they no longer crowd out the failure, not that they are gone.
    expect((out.match(/passing-suite-/g) ?? []).length).toBeLessThan(150);
  });

  it("leaves a passing stage's output alone", async () => {
    const res = await runGate({ cwd: process.cwd(), stages: [pass("test")] });
    expect(res.stages[0].output).toBe("test ok");
  });
});
