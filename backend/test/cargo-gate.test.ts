import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cargoStages,
  cargoToolchain,
  CargoToolchain,
  findCargoRoot,
  singleChangedCrate,
} from "../src/api/orchestrator/cargo-gate";
import { resolveGateStages } from "../src/api/orchestrator/workspace";
import { runGate } from "../src/engine/gate";

/**
 * The Rust half of the gate. "Green" must mean the same thing it means for a Node repo:
 * the toolchain actually ran and actually agreed — so these tests check what is run, and
 * (when a toolchain is installed) run it for real against a crate that is deliberately
 * broken in one specific way.
 */

const FULL: CargoToolchain = { cargo: true, clippy: true, rustfmt: true };
const names = (s: { name: string }[]) => s.map((x) => x.name);

let repo: string;

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), "bos-cargo-"));
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));

describe("finding the cargo workspace", () => {
  it("takes a root Cargo.toml", async () => {
    const dir = join(repo, "rooted");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), "[workspace]\n");
    expect(await findCargoRoot(dir, readdir)).toBe("");
  });

  it("takes a single top-level crate directory", async () => {
    const dir = join(repo, "nested");
    mkdirSync(join(dir, "engine"), { recursive: true });
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "engine", "Cargo.toml"), "[workspace]\n");
    expect(await findCargoRoot(dir, readdir)).toBe("engine");
  });

  it("refuses to guess when several top-level dirs have one", async () => {
    const dir = join(repo, "ambiguous");
    mkdirSync(join(dir, "a"), { recursive: true });
    mkdirSync(join(dir, "b"), { recursive: true });
    writeFileSync(join(dir, "a", "Cargo.toml"), "[workspace]\n");
    writeFileSync(join(dir, "b", "Cargo.toml"), "[workspace]\n");
    expect(await findCargoRoot(dir, readdir)).toBeNull();
  });

  it("says no for a repo with no Rust in it", async () => {
    const dir = join(repo, "node-only");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    expect(await findCargoRoot(dir, readdir)).toBeNull();
  });
});

describe("the stages a Rust repo is gated by", () => {
  it("runs check → fmt → clippy → test → build, in that order", () => {
    expect(names(cargoStages("", FULL))).toEqual([
      "typecheck (cargo)",
      "format (rustfmt)",
      "lint (clippy)",
      "test (cargo)",
      "build (cargo)",
    ]);
  });

  it("skips what the toolchain does not have, like a missing npm script", () => {
    expect(names(cargoStages("", { cargo: true, clippy: false, rustfmt: false }))).toEqual([
      "typecheck (cargo)",
      "test (cargo)",
      "build (cargo)",
    ]);
    expect(cargoStages("", { cargo: false, clippy: false, rustfmt: false })).toEqual([]);
  });

  it("fails clippy on warnings — a warning nobody sees is not a gate", () => {
    const clippy = cargoStages("", FULL).find((s) => s.name === "lint (clippy)")!;
    expect(clippy.args).toContain("-D");
    expect(clippy.args).toContain("warnings");
  });

  it("points the build at a per-task target dir so a retry is not a cold rebuild", () => {
    const cache = join(repo, "cache");
    for (const s of cargoStages("", FULL, { cacheDir: cache })) {
      expect(s.env?.CARGO_TARGET_DIR).toBe(cache);
    }
  });

  it("reaches a nested workspace through --manifest-path", () => {
    const check = cargoStages("engine", FULL).find((s) => s.name === "typecheck (cargo)")!;
    expect(check.args).toContain("--manifest-path");
    expect(check.args).toContain(join("engine", "Cargo.toml"));
  });

  it("narrows the test run to one crate, and keeps the full suite as the fallback", () => {
    const test = cargoStages("", FULL, { crate: "executor" }).find((s) => s.name === "test (cargo)")!;
    expect(test.args).toEqual(["test", "-p", "executor"]);
    expect(test.scope).toBe("crate executor");
    expect(test.fallbackArgs).toEqual(["test", "--workspace"]);
    // 101 is cargo's "tests failed" — a real verdict, not a reason to re-run everything.
    expect(test.hardFailCodes).toEqual([101]);
  });
});

describe("which crate a diff belongs to", () => {
  const wt = () => {
    const dir = mkdtempSync(join(tmpdir(), "bos-crate-"));
    mkdirSync(join(dir, "crates", "executor", "src"), { recursive: true });
    mkdirSync(join(dir, "crates", "scanner", "src"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[workspace]\nmembers = ["crates/*"]\n');
    writeFileSync(join(dir, "crates", "executor", "Cargo.toml"), '[package]\nname = "executor"\nversion = "0.1.0"\n');
    writeFileSync(join(dir, "crates", "scanner", "Cargo.toml"), '[package]\nname = "scanner"\nversion = "0.1.0"\n');
    return dir;
  };

  it("names the crate when every changed file is inside it", async () => {
    const dir = wt();
    expect(await singleChangedCrate(dir, "", ["crates/executor/src/lib.rs"])).toBe("executor");
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives up when the diff spans two crates", async () => {
    const dir = wt();
    expect(
      await singleChangedCrate(dir, "", ["crates/executor/src/lib.rs", "crates/scanner/src/lib.rs"]),
    ).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives up when the workspace manifest itself moved", async () => {
    const dir = wt();
    expect(await singleChangedCrate(dir, "", ["Cargo.toml"])).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ignores a diff with no Rust in it", async () => {
    const dir = wt();
    expect(await singleChangedCrate(dir, "", ["web/src/App.tsx"])).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("a polyglot repo is gated by both halves", () => {
  it("puts the commit check first, then cargo, then the npm scripts", async () => {
    const dir = join(repo, "polyglot");
    mkdirSync(dir, { recursive: true });
    writeFileSync(dir + "/Cargo.toml", "[workspace]\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit", test: "vitest run" } }),
    );
    const stages = names(await resolveGateStages(dir, "main", { scope: "full" }));
    expect(stages[0]).toBe("committed");
    // Both ecosystems are represented, and neither replaced the other.
    expect(stages).toContain("typecheck");
    expect(stages).toContain("test");
    if ((await cargoToolchain()).cargo) {
      expect(stages).toContain("typecheck (cargo)");
      expect(stages).toContain("build (cargo)");
      expect(stages.indexOf("typecheck (cargo)")).toBeLessThan(stages.indexOf("typecheck"));
    }
  });
});

/**
 * The end of the contract: a real crate, a real toolchain, a real verdict.
 *
 * Two levels, because they need different things from the machine. Type errors are caught
 * by `cargo check`, which needs nothing but rustc; running tests needs a **linker**, and a
 * Windows box without the MSVC build tools has cargo but cannot link a single binary. The
 * type-error assertion therefore always runs when cargo exists; the green-suite assertion
 * announces itself and steps aside when there is no linker, rather than reporting a
 * toolchain gap as a gate bug.
 */
describe("running the Rust gate for real", () => {
  let toolchain: CargoToolchain;
  let crate: string;
  const GREEN =
    "pub fn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() {\n        assert_eq!(super::add(2, 2), 4);\n    }\n}\n";
  const linkerMissing = (out: string) => /link\.exe|linking with|linker `?cc`? not found/i.test(out);

  beforeAll(async () => {
    toolchain = await cargoToolchain();
    crate = mkdtempSync(join(tmpdir(), "bos-rustgate-"));
    mkdirSync(join(crate, "src"), { recursive: true });
    writeFileSync(
      join(crate, "Cargo.toml"),
      '[package]\nname = "gate_probe"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n',
    );
  }, 120_000);

  afterAll(() => rmSync(crate, { recursive: true, force: true }));

  it(
    "rejects code that does not compile, with the compiler's own error as feedback",
    async () => {
      if (!toolchain.cargo) return; // no toolchain here — nothing to assert
      writeFileSync(join(crate, "src", "lib.rs"), 'pub fn add(a: i32, b: i32) -> i32 {\n    a + "two"\n}\n');
      const red = await runGate({
        cwd: crate,
        stages: cargoStages("", toolchain, { cacheDir: join(crate, ".gate-cache") }),
      });
      expect(red.passed).toBe(false);
      // The cheapest stage is the one that caught it — the gate did not build first.
      expect(red.stages[0].name).toBe("typecheck (cargo)");
      expect(red.feedback).toMatch(/cannot add|mismatched types|E0277|E0308/i);
    },
    600_000,
  );

  it(
    "passes a healthy crate, tests and all",
    async () => {
      if (!toolchain.cargo) return;
      writeFileSync(join(crate, "src", "lib.rs"), GREEN);
      const green = await runGate({
        cwd: crate,
        stages: cargoStages("", toolchain, { cacheDir: join(crate, ".gate-cache") }),
      });
      if (!green.passed && linkerMissing(green.feedback)) {
        // Real answer, wrong machine: rustc is here, a linker is not.
        console.warn("[cargo gate] no linker on this machine — skipping the green-suite assertion");
        return;
      }
      expect(green.passed, green.feedback).toBe(true);
      expect(green.stages.some((s) => s.name === "test (cargo)" && s.passed)).toBe(true);
      expect(green.stages.some((s) => s.name === "lint (clippy)" && s.passed)).toBe(true);
    },
    600_000,
  );
});
