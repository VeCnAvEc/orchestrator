import { Controller, Get } from "@nestjs/common";
import { loadConfig } from "../../common/env";
import { loadManifest, resolveModel } from "../../common/manifest";
import { MAX_COMPLEXITY, MIN_COMPLEXITY } from "../../engine/complexity";

/**
 * The model router, read-only (`GET /api/models`).
 *
 * A task carries the model it actually ran on (`task.model`), but that only exists once it
 * has been dispatched. This answers the other half — which model a task *will* get — for
 * every role at every complexity tier, so the board can label a card before it runs and
 * an operator can see a tier change move the task to another model.
 *
 * Resolution goes through the same `resolveModel` the dispatcher uses, so what this
 * promises and what actually runs cannot drift apart.
 */
@Controller("api/models")
export class ModelsController {
  @Get()
  routing() {
    const manifest = loadManifest();
    const defaultModel = loadConfig().defaultModel;
    const tiers: number[] = [];
    for (let t = MIN_COMPLEXITY; t <= MAX_COMPLEXITY; t++) tiers.push(t);

    const roles: Record<
      string,
      { model: string; fallbackModel: string | null; byTier: Record<string, string> }
    > = {};
    for (const role of Object.keys(manifest.roles ?? {})) {
      const base = resolveModel(role, { defaultModel });
      roles[role] = {
        model: base.model,
        fallbackModel: base.fallbackModel,
        byTier: Object.fromEntries(
          tiers.map((t) => [String(t), resolveModel(role, { complexity: t, defaultModel }).model]),
        ),
      };
    }
    return { defaultModel, roles };
  }
}
