# 14. Tearing down a worktree deletes the project's node_modules through the junction

**Status:** fixed — see below
**Found:** 2026-08-08, checking the Cronwise repo after the orchestrator finished it 12/12
clean. The run was a success; the repo it left behind could not run `npm run typecheck`.
**Cost:** the whole point of shared provisioning, on every project ever run. 11 of Cronwise's
12 tasks ran `npm install` out of their own turn budget, 8 of them only after a gate stage had
already failed on missing dependencies. This is very likely a contributor to
[bug 06](06-working-tree-emptied.md) and worth re-reading next to [bug 07](07-test-stage-now-dominates-rejections.md).

## What was observed

The finished project's own gate would not run:

```
$ npm run typecheck
"tsc" is not recognized as an internal or external command
$ ls node_modules
.vite            # 176 packages had been installed here at 17:54
```

`.git/bos-deps.sha1` was present and current, so as far as the orchestrator was concerned
the install was done and up to date.

Meanwhile every one of the 12 runs had passed all five gate stages
(`committed typecheck lint test build`), so the dependencies were clearly there *during* the
runs. Looking at what the agents actually did explains both halves — counting per run how
often the transcript contains `npm install`, and how often it contains a missing-dependency
error:

| task | `npm install` | missing-dep errors |
|---|---|---|
| Scaffold package + gate scripts | 6 | 0 |
| Core types and CronParseError | 0 | 0 |
| Numeric parser | 1 | 1 |
| Month/day names, descriptors | 1 | 4 |
| UTC occurrence engine | 1 | 1 |
| describe() | 1 | 0 |
| QA: parser suite | 1 | 0 |
| QA: occurrence suite | 4 | 2 |
| CLI | 2 | 2 |
| QA: CLI suite | 2 | 1 |
| README | 6 | 2 |
| Security audit | 3 | 1 |

A representative one, from the "Month/day names" run — the agent's first gate attempt:

```
> cronwise@0.1.0 typecheck
> tsc --noEmit
src/cli.ts(4,1): error TS2584: Cannot find name 'console'.
src/index.test.ts(1,38): error TS2307: Cannot find module 'vitest'.
...
Bash: npm install
```

So the pattern is: each task arrives to an empty `node_modules`, discovers it the hard way,
installs into it (through the junction, which repopulates the shared directory), finishes
green — and then its own teardown empties it again for the next task. The last teardown of
the project has nobody left to repair it, which is the state the repo was found in.

## The cause

Every worktree gets the main repo's `node_modules` as a **Windows junction**
(`linkWorktreeDeps`), and every teardown removes the worktree with
`git worktree remove --force <path>`.

**Git follows the junction and deletes what is on the far side of it.** Reduced to a probe
with no orchestrator in it at all:

```js
fs.symlinkSync(shared, path.join(wt, "node_modules"), "junction");
execFileSync("git", ["worktree", "remove", "--force", wt], { cwd: repo });
// shared before: [ '.bin', 'typescript' ]
// shared after : []
```

The reason this was never suspected in the JS parts of the teardown is that **Node does not
behave this way**. The same probe against `fs.promises.rm(wt, { recursive: true, force: true })`
— the line that runs immediately after the git command — leaves the target untouched: it
unlinks the junction rather than recursing into it. Both deleters sit two lines apart in
`destroyWorktree`, and only one of them is destructive.

The second half of the bug is what let it persist silently. `ensureRepoDeps` decided whether
to install with:

```ts
if (existsSync(nodeModules) && prev === key) return; // up to date
```

An emptied `node_modules` still *exists*, and the manifest hash had not changed, so the
answer was "up to date" every single time. The one mechanism that could have repaired the
damage was the one thing guaranteed not to notice it.

## The fix

Break the link before anything deletes the checkout — `unlinkSharedDeps()`, called at the top
of `destroyWorktree`, `discardWorktree`, `pruneTaskWorktree`, and the stale-worktree cleanup
inside `createWorktree` (the retry path, which removes a worktree without going through
either of the first two). It `lstat`s `<worktree>/node_modules`, does nothing unless it is a
link — an agent's own install is its own business — and otherwise unlinks it, trying `unlink`
then `rmdir` because a junction is a directory entry on Windows and a symlink elsewhere.

Ordering the removal explicitly is the right level for this. The alternative, teaching each
deleter about reparse points, means being right about `git worktree remove`, `git clean`,
`fs.rm` and whatever removes a directory next; there is nothing to be right about if the link
is already gone when they run.

And `ensureRepoDeps` now asks whether there is an install rather than whether there is a
directory (`hasInstall()`: any entry that is not a tool cache like `.vite`). Belt and braces —
if something empties the directory by another route, the next task reinstalls instead of
inheriting the hole.

`test/worktree-shared-deps.test.ts` covers all three teardown paths against a real git repo
with a real junction. Verified red before the fix and green after: with `unlinkSharedDeps`
stubbed out, three of the four teardown cases fail with the shared install emptied.
