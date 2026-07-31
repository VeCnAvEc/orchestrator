import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from "@nestjs/common";
import { IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import { CredentialsService, CredentialsUnavailableError } from "./credentials.service";

/**
 * Credentials API. Deliberately asymmetric: values go in, only masks come out. There is
 * no endpoint that returns a stored secret — the one place a value is decrypted is the
 * orchestrator, when it hands a grant to an agent process.
 */
export class CreateCredentialDto {
  @IsString()
  @MaxLength(120)
  name!: string;

  @IsString()
  @MaxLength(20_000)
  value!: string;

  @IsOptional()
  @IsIn(["env", "ssh"])
  kind?: "env" | "ssh";

  @IsOptional()
  @IsUUID()
  projectId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** Roles allowed to receive it; empty means every role. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  roles?: string[];
}

@Controller("api/credentials")
export class CredentialsController {
  constructor(private readonly credentials: CredentialsService) {}

  private guard(): void {
    if (!this.credentials.available) {
      throw new ServiceUnavailableException(this.credentials.unavailableReason ?? "credentials unavailable");
    }
  }

  /** Masked list: global credentials plus those scoped to `projectId`. */
  @Get()
  async list(@Query("projectId") projectId?: string) {
    this.guard();
    return this.credentials.list(projectId ?? null);
  }

  @Post()
  async create(@Body() dto: CreateCredentialDto) {
    this.guard();
    try {
      return await this.credentials.put({
        name: dto.name,
        value: dto.value,
        kind: dto.kind ?? "env",
        projectId: dto.projectId ?? null,
        description: dto.description ?? "",
        roles: dto.roles ?? [],
      });
    } catch (e) {
      if (e instanceof CredentialsUnavailableError) throw new ServiceUnavailableException(e.message);
      throw new BadRequestException((e as Error).message);
    }
  }

  @Delete(":id")
  async remove(@Param("id") id: string) {
    this.guard();
    if (!(await this.credentials.remove(id))) throw new NotFoundException(`credential ${id} not found`);
    return { deleted: id };
  }
}
