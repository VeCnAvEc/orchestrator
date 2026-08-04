# 06. The project's working tree ends up emptied of every tracked file

**Status:** mitigated in `fe05eb9` — **root cause still unknown**
**Found:** 2026-08-03, the operator noticed `apps/` was missing from the repo
**Cost:** none directly; the code was always safe in git. But it looks exactly like data loss,
and it can break `npm install` in the project repo.

## What was observed

`git status` in `workspace/e2feb1ac-…` showed **105 tracked files deleted from disk** while
HEAD and the index were perfectly intact. The whole of `apps/` — 70 files — was gone from the
working tree and present in git. `git checkout -- .` restored all of it.

This is a recurrence: the same symptom was recorded as bug 0b in `NEXT-PHASE.md` and marked
fixed, by adding `git checkout -- .` after every merge in `mergeWorktree`.

## The cause — honestly, not established

The repo's reflog shows `reset: moving to HEAD` in the **main** repo at 04:20:28, between two
merges. **Nothing in this codebase issues `git reset`** — a grep over `backend/src` returns
no match. So an agent did it, from inside a worktree, in a way that reached the shared repo.
Which agent and which command is not established.

Candidates considered and not confirmed: `git stash` (several "WIP on main" dangling commits
exist, so agents do stash), a `cd` out of the worktree, or a `git` invocation with an
explicit `-C`/`--git-dir`.

## The mitigation

Rather than guess at the command, every repo-mutating step now converges the tree back to
HEAD and **logs how many files it had to restore**:

```
working tree had 105 tracked file(s) missing after merge — restored from HEAD
```

So the next occurrence is visible with a timestamp and an operation name attached, instead of
being discovered by a human noticing an empty folder. That log line is what will identify the
culprit.

It matters beyond cosmetics: `ensureRepoDeps` installs from the main repo's `package.json`,
and an operator opening the project sees an empty folder and assumes the work was lost.
