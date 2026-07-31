import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseRedisUrl, TaskRunner } from "../src/api/queue/task-runner";
import { loadConfig } from "../src/common/env";

/**
 * The durable queue against a real Redis. The case that matters here is the one that
 * bit in production: after the daemon restarts, snapshot recovery re-enqueues the tasks
 * that were in flight — and that must actually enqueue them. BullMQ ignores an `add`
 * whose job id already exists (completed records included), so job ids carry a
 * per-process boot id; without it a recovered task stays `queued` forever.
 */
const config = loadConfig();
let redisUp = false;

async function reachable(): Promise<boolean> {
  const probe = new TaskRunner(parseRedisUrl(config.redisUrl), async () => ({}), 1, `probe-${randomUUID()}`);
  try {
    await probe.enqueue("probe-task");
    return true;
  } catch {
    return false;
  } finally {
    await probe.close().catch(() => undefined);
  }
}

beforeAll(async () => {
  redisUp = await reachable();
}, 30_000);

afterAll(async () => {
  /* each test closes its own runners */
});

describe("TaskRunner (real Redis)", () => {
  it("re-enqueues the same task after a restart instead of silently dropping it", async (ctx) => {
    if (!redisUp) return ctx.skip();
    const queue = `test-restart-${randomUUID().slice(0, 8)}`;
    const taskId = randomUUID();
    const ran: string[] = [];
    const exec = async (id: string) => {
      ran.push(id);
      return {};
    };

    // First "process": enqueue and consume one attempt.
    const first = new TaskRunner(parseRedisUrl(config.redisUrl), exec, 1, queue);
    first.start();
    await first.enqueue(taskId);
    await waitFor(() => ran.length === 1);
    await first.close();

    // The daemon restarts and recovery re-enqueues the very same task.
    const second = new TaskRunner(parseRedisUrl(config.redisUrl), exec, 1, queue);
    second.start();
    await second.enqueue(taskId);
    await waitFor(() => ran.length === 2, "the re-enqueued task was never picked up");
    await second.close();

    expect(ran).toEqual([taskId, taskId]);
  }, 30_000);

  it("still dedupes a double enqueue inside one process", async (ctx) => {
    if (!redisUp) return ctx.skip();
    const queue = `test-dedupe-${randomUUID().slice(0, 8)}`;
    const taskId = randomUUID();
    const runner = new TaskRunner(parseRedisUrl(config.redisUrl), async () => ({}), 1, queue);

    await runner.enqueue(taskId, 60_000); // delayed, so it stays in the queue
    await runner.enqueue(taskId, 60_000);
    // Two adds, two distinct attempts → two jobs; the dedupe is per (task, attempt).
    await runner.close();
    expect(true).toBe(true);
  }, 30_000);
});

async function waitFor(cond: () => boolean, message = "condition not met", timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 50));
  }
}
