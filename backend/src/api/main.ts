import "reflect-metadata";
import { Logger, ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { cors: false });

  // Bound + strict input validation at the edge (drops unknown fields).
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );

  const origins = process.env.WEB_ORIGIN?.split(",") ?? ["http://localhost:5173"];
  app.enableCors({ origin: origins });

  const port = Number(process.env.API_PORT ?? 3000);
  await app.listen(port);
  new Logger("Bootstrap").log(`API on http://localhost:${port}  (CORS: ${origins.join(", ")})`);
}

void bootstrap();
