import { describe, expect, it } from "vitest";
import { StoreService } from "../src/api/store/store.service";
import { AgentRole } from "../src/entities/enums";

/**
 * Planning is the one thing a project pays for that no task owns: it runs before the first
 * task row exists. The in-memory store derives project spend from its tasks, so money with
 * no task to sit on used to vanish (bug 13) — the cap read a number that was short by the
 * price of the plan.
 */
describe("off-task spend (the planner's own run)", () => {
  it("counts toward the project's spend and its budget cap", async () => {
    const store = new StoreService();
    const p = await store.createProject("planned project", "spec", 2_000_000); // $2 budget

    const after = await store.addSpend(p.id, 1_250_000, true); // $1.2473-ish, rounded
    expect(after.spentMicroUsd).toBe(1_250_000);
    expect(after.exhausted).toBe(false);
    expect((await store.getProject(p.id))!.costMicroUsd).toBe(1_250_000);

    // ...and it stacks with what the tasks go on to spend, rather than being replaced by it.
    const t = await store.createTask(store.emptyTask(p.id, { title: "t", role: AgentRole.Backend }));
    await store.patchTask(t.id, { costMicroUsd: 800_000 });
    const withTask = await store.addSpend(p.id, 800_000);
    expect(withTask.spentMicroUsd).toBe(2_050_000);
    expect(withTask.exhausted).toBe(true);
  });

  it("ignores a delta that is not flagged off-task, which the tasks already carry", async () => {
    const store = new StoreService();
    const p = await store.createProject("ordinary project", "spec", 0);
    const t = await store.createTask(store.emptyTask(p.id, { title: "t", role: AgentRole.Backend }));

    await store.patchTask(t.id, { costMicroUsd: 500_000 });
    const after = await store.addSpend(p.id, 500_000); // the attempt's cost, already on the task
    expect(after.spentMicroUsd).toBe(500_000); // not 1_000_000
  });
});
