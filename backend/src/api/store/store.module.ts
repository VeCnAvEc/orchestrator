import { Global, Inject, Logger, Module, OnApplicationShutdown } from "@nestjs/common";
import { DataSource } from "typeorm";
import { Event, Project, Run, Task } from "../../entities";
import { InitialSchema1730000000000 } from "../../migrations/1730000000000-InitialSchema";
import { AppConfig, loadConfig } from "../../common/env";
import { createMemory } from "../../memory";
import { STORE } from "./store.interface";
import { StoreService } from "./store.service";
import { TypeOrmStore } from "./typeorm-store";

/**
 * Persistence wiring. `STORE=postgres` boots a TypeORM DataSource (running pending
 * migrations) and serves the Postgres store; anything else keeps the zero-setup
 * in-memory store. Everything downstream depends on the `STORE` token, so neither the
 * API nor the orchestrator knows which one it got.
 */
export const DATA_SOURCE = Symbol("DataSource");
export const CONFIG = Symbol("AppConfig");
export const MEMORY = Symbol("MemoryPort");

@Global()
@Module({
  providers: [
    { provide: CONFIG, useFactory: (): AppConfig => loadConfig() },
    {
      provide: DATA_SOURCE,
      inject: [CONFIG],
      useFactory: async (config: AppConfig): Promise<DataSource | null> => {
        if (config.store !== "postgres") return null;
        const ds = new DataSource({
          type: "postgres",
          url: config.databaseUrl,
          entities: [Project, Task, Run, Event],
          migrations: [InitialSchema1730000000000],
          migrationsRun: true,
          synchronize: false,
          logging: ["error", "warn"],
        });
        await ds.initialize();
        new Logger("Store").log(`Postgres store ready (${config.databaseUrl.replace(/:[^:@/]*@/, ":***@")})`);
        return ds;
      },
    },
    {
      provide: STORE,
      inject: [CONFIG, DATA_SOURCE],
      useFactory: (config: AppConfig, ds: DataSource | null) => {
        if (config.store === "postgres" && ds) return new TypeOrmStore(ds);
        new Logger("Store").log("in-memory store (zero-setup demo)");
        return new StoreService();
      },
    },
    {
      provide: MEMORY,
      inject: [CONFIG, DATA_SOURCE],
      useFactory: (config: AppConfig, ds: DataSource | null) => createMemory(config, ds),
    },
  ],
  exports: [STORE, MEMORY, DATA_SOURCE, CONFIG],
})
export class StoreModule implements OnApplicationShutdown {
  constructor(@Inject(DATA_SOURCE) private readonly ds: DataSource | null) {}

  async onApplicationShutdown(): Promise<void> {
    if (this.ds?.isInitialized) await this.ds.destroy();
  }
}
