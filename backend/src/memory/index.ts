import { Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import { AppConfig } from "../common/env";
import { LocalEmbedder } from "./embedder";
import { PgMemory } from "./pg-memory";
import { QdrantClient } from "./qdrant";
import { MemoryPort, NullMemory } from "./types";

export * from "./types";
export { PgMemory } from "./pg-memory";
export { LocalEmbedder, NullEmbedder } from "./embedder";
export { QdrantClient } from "./qdrant";
export { attemptMemory } from "./evidence";

/**
 * Pick the memory implementation from config. Memory is optional by design: the loop
 * must run identically without it, so anything missing (no database, no Qdrant)
 * degrades instead of failing.
 */
export function createMemory(config: AppConfig, ds: DataSource | null): MemoryPort {
  const log = new Logger("Memory");
  if (config.memory === "off" || !ds) {
    log.log("memory off");
    return new NullMemory();
  }
  if (config.memory === "hybrid") {
    const memory = new PgMemory(ds, {
      client: new QdrantClient(config.qdrantUrl),
      embedder: new LocalEmbedder(config.embeddingModel),
    });
    log.log(`memory hybrid — Postgres graph + Qdrant vectors (${config.embeddingModel}, local)`);
    return memory;
  }
  log.log("memory pg — Postgres bi-temporal graph, lexical recall");
  return new PgMemory(ds);
}
