import "reflect-metadata";
import { Logger, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { loadConfig } from "../common/env";
import { AppModule } from "./app.module";

async function bootstrap() {
  // .env is read before Nest builds the module graph — the store/queue/runner
  // providers are chosen from it.
  const config = loadConfig();

  const app = await NestFactory.create(AppModule, { cors: false });
  app.enableShutdownHooks(); // close the DataSource + queue workers cleanly

  // Bound + strict input validation at the edge (drops unknown fields).
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );

  app.enableCors({ origin: config.webOrigins });

  await app.listen(config.apiPort);
  new Logger("Bootstrap").log(
    `API on http://localhost:${config.apiPort}  (CORS: ${config.webOrigins.join(", ")})  ` +
      `store=${config.store} queue=${config.queue} runner=${config.runner}`,
  );
}

void bootstrap();
