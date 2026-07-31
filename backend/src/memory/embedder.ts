/**
 * Embeddings for vector recall.
 *
 * The orchestrator runs on a Claude subscription and there is no embeddings API behind
 * it, so vectors are produced **locally** by a small sentence-transformer through
 * transformers.js (ONNX, CPU). The model is downloaded once into the HF cache and then
 * works offline; nothing leaves the machine.
 *
 * `Embedder` is a port on purpose — swapping in a hosted embeddings API later is one
 * class, and `NullEmbedder` keeps the rest of the system working with vectors disabled.
 */
export interface Embedder {
  /** Dimensionality of the produced vectors (the vector index needs it up front). */
  readonly dims: number;
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
  close(): Promise<void>;
}

export class NullEmbedder implements Embedder {
  readonly dims = 0;
  readonly model = "none";
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map(() => []);
  }
  async close(): Promise<void> {}
}

/** Known local models and their output dimensions. */
const DIMS: Record<string, number> = {
  "Xenova/all-MiniLM-L6-v2": 384,
  "Xenova/all-MiniLM-L12-v2": 384,
  "Xenova/bge-small-en-v1.5": 384,
};

type Pipeline = (texts: string[], opts: Record<string, unknown>) => Promise<{ tolist(): number[][] }>;

export class LocalEmbedder implements Embedder {
  readonly model: string;
  readonly dims: number;
  private pipe: Pipeline | null = null;
  private loading: Promise<Pipeline> | null = null;

  constructor(model = "Xenova/all-MiniLM-L6-v2", dims?: number) {
    this.model = model;
    this.dims = dims ?? DIMS[model] ?? 384;
  }

  /** Lazy: the model (≈90 MB) is only fetched the first time something is embedded. */
  private async pipeline(): Promise<Pipeline> {
    if (this.pipe) return this.pipe;
    if (!this.loading) {
      this.loading = (async () => {
        const { pipeline } = (await import("@huggingface/transformers")) as unknown as {
          pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<Pipeline>;
        };
        const p = await pipeline("feature-extraction", this.model, { dtype: "fp32" });
        this.pipe = p;
        return p;
      })();
    }
    return this.loading;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!texts.length) return [];
    const pipe = await this.pipeline();
    // Mean pooling + L2 norm is what all-MiniLM expects; the output is then
    // directly comparable with cosine distance.
    const output = await pipe(texts, { pooling: "mean", normalize: true });
    return output.tolist();
  }

  async close(): Promise<void> {
    this.pipe = null;
    this.loading = null;
  }
}
