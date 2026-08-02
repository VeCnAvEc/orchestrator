import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { CommandStage } from "../../engine/gate";

const exec = promisify(execFile);

/**
 * Rust half of the deterministic gate.
 *
 * The gate's contract does not change: the same four stages in the same order, fail-fast,
 * and only the ones the target repo can actually run. What changes is that "what the repo
 * defines" is no longer just `package.json` scripts — a repo with a `Cargo.toml` gets
 * `cargo check → rustfmt → clippy → cargo test → cargo build`. A polyglot repo (a Rust
 * engine next to a Node API and a React app) gets both halves.
 *
 * Two things matter for cost rather than correctness, and both are handled here:
 *  - a **per-task `CARGO_TARGET_DIR`**, so attempt two is not a cold rebuild of the whole
 *    dependency tree — by far the biggest wall-clock item in a Rust gate;
 *  - a **longer timeout**, because a first cold build legitimately takes minutes and
 *    killing it would spend a retry on something that was never broken.
 */

/** A cold build compiles the world; the npm default of 5 minutes is not enough. */
const CARGO_TIMEOUT_MS = 20 * 60_000;

/**
 * `cargo` on Windows is installed under `~/.cargo/bin` and is not always on the PATH the
 * daemon inherited. Resolving it here means a freshly installed toolchain works without
 * re-logging-in — and an absolute path is what gets handed to spawn, never shell text.
 */
export function cargoBin(): string {
  const local = join(homedir(), ".cargo", "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
  return existsSync(local) ? local : "cargo";
}

export interface CargoToolchain {
  /** cargo itself is runnable. */
  cargo: boolean;
  /** `cargo clippy` is installed (rustup's default profile ships it). */
  clippy: boolean;
  /** `cargo fmt` is installed. */
  rustfmt: boolean;
}

let cached: CargoToolchain | null = null;

async function has(args: string[]): Promise<boolean> {
  try {
    await exec(cargoBin(), args, { timeout: 30_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * What this machine's toolchain can actually run, probed once per process. A missing
 * component means the stage is skipped, exactly like an npm script the repo never
 * defined — gating on a tool that is not installed would fail work that is fine.
 */
export async function cargoToolchain(force = false): Promise<CargoToolchain> {
  if (cached && !force) return cached;
  const cargo = await has(["--version"]);
  cached = cargo
    ? { cargo, clippy: await has(["clippy", "--version"]), rustfmt: await has(["fmt", "--version"]) }
    : { cargo: false, clippy: false, rustfmt: false };
  return cached;
}

/** Reset the probe — used by tests, and after a toolchain is installed mid-life. */
export function resetToolchainProbe(): void {
  cached = null;
}

/**
 * Where the cargo workspace lives, relative to the repo root: `""` for a root
 * `Cargo.toml`, otherwise a single top-level directory that has one (`engine/`,
 * `rust/`, …). Null when the repo has no Rust in it.
 *
 * Deliberately shallow: a manifest buried three levels down is a crate inside some
 * workspace, not the thing to point the gate at.
 */
export async function findCargoRoot(
  repoDir: string,
  listDir: (d: string) => Promise<string[]>,
): Promise<string | null> {
  if (existsSync(join(repoDir, "Cargo.toml"))) return "";
  let entries: string[];
  try {
    entries = await listDir(repoDir);
  } catch {
    return null;
  }
  const found = entries
    .filter((e) => !e.startsWith(".") && e !== "node_modules")
    .sort()
    .filter((e) => existsSync(join(repoDir, e, "Cargo.toml")));
  // More than one candidate means we cannot say which is "the" workspace; gate the
  // whole repo through npm rather than guess and half-gate it.
  return found.length === 1 ? found[0] : null;
}

/** The `name` under `[package]`, for narrowing a test run to one crate. */
async function crateName(manifestPath: string): Promise<string | null> {
  try {
    const toml = await readFile(manifestPath, "utf8");
    const pkg = toml.split(/^\s*\[/m).find((s) => s.startsWith("package]"));
    return /(^|\n)\s*name\s*=\s*"([^"]+)"/.exec(pkg ?? "")?.[2] ?? null;
  } catch {
    return null;
  }
}

/**
 * The one crate every changed file belongs to, or null.
 *
 * Walking up from each file to its nearest `Cargo.toml` is what "which crate is this"
 * actually means in a workspace; if the files disagree, or any of them sits above the
 * crates (a workspace manifest, a lockfile), there is no single crate and the whole
 * workspace is tested.
 */
export async function singleChangedCrate(
  worktree: string,
  cargoRoot: string,
  changedFiles: string[],
): Promise<string | null> {
  const rustFiles = changedFiles.filter((f) => f.endsWith(".rs") || f.endsWith("Cargo.toml"));
  if (!rustFiles.length) return null;
  const base = cargoRoot ? join(worktree, cargoRoot) : worktree;
  const manifests = new Set<string>();
  for (const rel of rustFiles) {
    const abs = join(worktree, rel);
    if (!abs.startsWith(base + sep) && abs !== base) return null;
    let dir = dirname(abs);
    let manifest: string | null = null;
    // Walk up to the workspace root looking for the crate this file belongs to.
    while (dir.startsWith(base)) {
      const candidate = join(dir, "Cargo.toml");
      if (existsSync(candidate)) {
        manifest = candidate;
        break;
      }
      if (dir === base) break;
      dir = dirname(dir);
    }
    if (!manifest || manifest === join(base, "Cargo.toml")) return null;
    manifests.add(manifest);
    if (manifests.size > 1) return null;
  }
  const only = [...manifests][0];
  return only ? crateName(only) : null;
}

export interface CargoStageOptions {
  /** Absolute per-task directory for `CARGO_TARGET_DIR` (survives between attempts). */
  cacheDir?: string;
  /** The single crate the diff touched, when there is one — narrows the test stage. */
  crate?: string | null;
}

/**
 * The Rust stages for a repo, named so a polyglot gate reads unambiguously
 * (`typecheck (cargo)` next to `typecheck`).
 *
 * `--all-targets` on the check stage compiles the test targets too, so the later test
 * stage reuses those artifacts out of the shared target dir instead of building twice.
 */
export function cargoStages(
  cargoRoot: string,
  toolchain: CargoToolchain,
  opts: CargoStageOptions = {},
): CommandStage[] {
  if (!toolchain.cargo) return [];
  const bin = cargoBin();
  const manifest = cargoRoot ? [`--manifest-path`, join(cargoRoot, "Cargo.toml")] : [];
  const env: Record<string, string> = { CARGO_TERM_COLOR: "never" };
  if (opts.cacheDir) env.CARGO_TARGET_DIR = opts.cacheDir;
  const common = { command: bin, env, timeoutMs: CARGO_TIMEOUT_MS };
  const stages: CommandStage[] = [
    { ...common, name: "typecheck (cargo)", args: ["check", "--workspace", "--all-targets", ...manifest] },
  ];

  if (toolchain.rustfmt) {
    stages.push({ ...common, name: "format (rustfmt)", args: ["fmt", "--all", ...manifest, "--", "--check"] });
  }
  if (toolchain.clippy) {
    stages.push({
      ...common,
      name: "lint (clippy)",
      args: ["clippy", "--workspace", "--all-targets", ...manifest, "--", "-D", "warnings"],
    });
  }

  const testArgs = ["test", "--workspace", ...manifest];
  if (opts.crate) {
    stages.push({
      ...common,
      name: "test (cargo)",
      args: ["test", "-p", opts.crate, ...manifest],
      scope: `crate ${opts.crate}`,
      // 101 is "tests failed" — a real verdict, not a reason to re-run everything.
      hardFailCodes: [101],
      fallbackArgs: testArgs,
    });
  } else {
    stages.push({ ...common, name: "test (cargo)", args: testArgs });
  }

  stages.push({ ...common, name: "build (cargo)", args: ["build", "--workspace", ...manifest] });
  return stages;
}
