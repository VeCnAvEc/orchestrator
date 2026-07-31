/**
 * Minimal Qdrant client over its REST API — the flat-vector half of memory recall.
 *
 * Written by hand rather than pulling the SDK: we need four calls (create collection,
 * upsert, search, delete-by-project), and a dependency-free client keeps the driver
 * layer honest about what it talks to.
 */

export interface QdrantPoint {
  id: string; // our row id (uuid) — Qdrant accepts uuid or uint64
  vector: number[];
  payload: Record<string, unknown>;
}

export interface QdrantHit {
  id: string;
  score: number;
  payload: Record<string, unknown>;
}

export class QdrantError extends Error {}

export class QdrantClient {
  constructor(
    private readonly url: string,
    private readonly apiKey?: string,
  ) {}

  private async call<T>(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> {
    const { timeoutMs = 10_000, ...rest } = init;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.url.replace(/\/$/, "")}${path}`, {
        ...rest,
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          ...(this.apiKey ? { "api-key": this.apiKey } : {}),
          ...(rest.headers ?? {}),
        },
      });
      if (!res.ok) {
        throw new QdrantError(`${rest.method ?? "GET"} ${path} → ${res.status}: ${(await res.text()).slice(0, 300)}`);
      }
      return (await res.json()) as T;
    } catch (e) {
      if (e instanceof QdrantError) throw e;
      throw new QdrantError(`${rest.method ?? "GET"} ${path} failed: ${(e as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** True when the server answers — used to degrade to lexical-only recall. */
  async healthy(timeoutMs = 2000): Promise<boolean> {
    try {
      await this.call("/collections", { timeoutMs });
      return true;
    } catch {
      return false;
    }
  }

  /** Create the collection if it is missing (idempotent). */
  async ensureCollection(name: string, size: number, distance: "Cosine" | "Dot" | "Euclid" = "Cosine"): Promise<void> {
    try {
      await this.call(`/collections/${encodeURIComponent(name)}`);
      return; // already there
    } catch {
      /* fall through to create */
    }
    await this.call(`/collections/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({ vectors: { size, distance } }),
    });
  }

  async upsert(collection: string, points: QdrantPoint[]): Promise<void> {
    if (!points.length) return;
    await this.call(`/collections/${encodeURIComponent(collection)}/points?wait=true`, {
      method: "PUT",
      body: JSON.stringify({ points }),
    });
  }

  async search(
    collection: string,
    vector: number[],
    opts: { limit?: number; filter?: Record<string, unknown> } = {},
  ): Promise<QdrantHit[]> {
    const body = {
      vector,
      limit: opts.limit ?? 10,
      with_payload: true,
      ...(opts.filter ? { filter: opts.filter } : {}),
    };
    const res = await this.call<{ result: Array<{ id: string; score: number; payload: Record<string, unknown> }> }>(
      `/collections/${encodeURIComponent(collection)}/points/search`,
      { method: "POST", body: JSON.stringify(body) },
    );
    return res.result.map((r) => ({ id: String(r.id), score: r.score, payload: r.payload ?? {} }));
  }

  /** Drop everything a project put in the index (project deleted / memory reset). */
  async deleteByProject(collection: string, projectId: string): Promise<void> {
    await this.call(`/collections/${encodeURIComponent(collection)}/points/delete?wait=true`, {
      method: "POST",
      body: JSON.stringify({ filter: { must: [{ key: "projectId", match: { value: projectId } }] } }),
    });
  }
}

/** Filter helper: only this project's points. */
export function projectFilter(projectId: string, kind?: "fact" | "episode"): Record<string, unknown> {
  const must: Array<Record<string, unknown>> = [{ key: "projectId", match: { value: projectId } }];
  if (kind) must.push({ key: "kind", match: { value: kind } });
  return { must };
}
