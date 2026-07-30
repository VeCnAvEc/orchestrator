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
