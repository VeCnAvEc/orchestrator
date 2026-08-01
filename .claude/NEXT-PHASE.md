# NEXT PHASE — Orchestrator UX & features (backlog TZ)

> Recorded 2026-08-01 at the user's request. **Do not start yet.**
> Sequencing: execute **after** the "Dota Match Tracker" test run finishes **and** after we
> reproduce + fix the bugs found while testing the current version. The user will explicitly
> ask to begin. Until then this is a captured spec only.
>
> These features target the **orchestrator app itself** (NestJS backend + React frontend),
> not any target project it builds.

## 1. Per-task prompt list on the frontend (with cost)
On a task, show the list of **prompts that were sent for that task** (one per attempt/run).
- Each prompt shows its **final cost** once its run is completed.
- If the prompt/run is still **in progress → do NOT show a cost** (blank / "running").
- Backend already stores this as `Run` + `Event` rows per task; surface them in the task view.

## 2. Prompt count per task
When opening a task, show the **total number of prompts** (runs/attempts) for that task —
a simple count at the top of the task detail.

## 3. "How the task was done" description on task open
When opening a task, show a **description of how it was completed** (a human-readable summary
of what the agent did). Source: the run transcript / final result event / a generated summary.
Ties into the existing transcript work (`feat(ui): transcripts`).

## 4. Project skills — view + add + edit
On a project, show the **list of skills** used by its agents. Allow the operator to:
- view each skill,
- **add a new skill**,
- **edit an existing skill**.
Backend: skills currently live in `agents/skills/*.md` referenced by `agents/manifest.json`.
Needs a skills API (CRUD) + a frontend page/panel. Decide storage (files vs DB) during planning.

## 5. Delete a project
Add the ability to **delete a project** (and its tasks/runs/events, and optionally its
workspace repo). Backend: `DELETE /api/projects/:id` with cascade; frontend: a delete action
with confirmation.

## 6. In-app AI assistant (per-task chat)
An **AI assistant inside the app**. Example flow: the user opens a task and wants to ask
something about it, or **translate** something, or ask to **fix** something — the assistant
answers and **explains the current task** (it has the task's context: spec, prompts, runs,
feedback, produced code/diff). Backend: an assistant endpoint that builds context from the
task and calls the Claude CLI/subscription; frontend: a chat panel on the task view.

## 7. Full live updates
Everything must update **live** — the user should see a task move from **in progress → Done**
(and similar transitions) in real time without refresh. socket.io live-store already exists;
audit and make sure ALL relevant transitions (task status, run start/finish, prompt cost,
project progress) push live and the UI animates them.

## 8. Rebrand: remove all "BOS", use "vecnavec Orchestrator"
Remove **every** "BOS" mention across the app and replace with the nickname
**"vecnavec Orchestrator"** — UI titles/headers, page `<title>`, README/docs where user-facing,
env/service names where they surface to the user, Telegram messages, etc. Do a full sweep
(`grep -ri "bos"`), keep code identifiers sane, but no "BOS" visible anywhere to the user.

---
### Notes for when we start
- Items 1–3, 7 are mostly **surfacing existing backend data** (Run/Event/transcript) + live wiring.
- Items 4–6 need **new backend endpoints** (skills CRUD, project delete, assistant).
- Item 8 is a **global rebrand sweep**.
- Confirm with the user whether skills are edited as files-in-repo or moved to DB (#4).
