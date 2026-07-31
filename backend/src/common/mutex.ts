/**
 * A keyed async mutex: work under the same key runs strictly one at a time, work
 * under different keys runs in parallel. Used to make a shared resource single-writer
 * (the target repo's index, a migration, a lock file) without serializing everything.
 *
 * FIFO by construction — each waiter chains onto the tail of its key's promise chain.
 * The stored chain never rejects, so one failed critical section cannot deadlock the
 * queue behind it.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const chain = previous.then(() => held);
    this.tails.set(key, chain);

    await previous; // safe: stored chains resolve, never reject
    try {
      return await fn();
    } finally {
      release();
      // Nobody queued behind us → drop the key so the map doesn't grow unbounded.
      if (this.tails.get(key) === chain) this.tails.delete(key);
    }
  }

  /** True while something holds (or waits for) the key — diagnostics/tests only. */
  busy(key: string): boolean {
    return this.tails.has(key);
  }
}
