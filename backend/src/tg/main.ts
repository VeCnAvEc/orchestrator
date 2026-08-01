import { Bot, Context } from "grammy";
import { loadConfig } from "../common/env";

/**
 * Telegram intake listener (grammY). A message or an uploaded .md file becomes a
 * spec (TZ) that is submitted to the orchestrator API. This is the "spec in →
 * orchestrator runs it" channel from Telegram.
 *
 * Security (agents/skills/security.md §8): only allowlisted user ids may submit;
 * the spec text is untrusted and is length-bounded (the API bounds it again).
 */

const config = loadConfig();
const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const API_URL = process.env.API_URL ?? `http://localhost:${config.apiPort}`;
const BOARD_URL = config.webOrigins[0] ?? "http://localhost:5173";
const ALLOWED = new Set(
  (process.env.TELEGRAM_ALLOWED_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
);
const MAX_SPEC = 50_000;

if (!TOKEN) {
  console.error(
    "TELEGRAM_BOT_TOKEN is not set. Set it (and TELEGRAM_ALLOWED_IDS) in .env to run the bot.",
  );
  process.exit(1);
}

const bot = new Bot(TOKEN);

/** Reject anyone not on the allowlist (empty allowlist = allow nobody). */
function authorized(ctx: Context): boolean {
  const id = ctx.from?.id;
  return id !== undefined && ALLOWED.has(String(id));
}

/** Submit a spec to the orchestrator API; return the created project id. */
async function submitSpec(name: string, spec: string): Promise<string> {
  const res = await fetch(`${API_URL}/api/projects`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name.slice(0, 200), spec: spec.slice(0, MAX_SPEC) }),
  });
  if (!res.ok) throw new Error(`API ${res.status}: ${await res.text()}`);
  const project = (await res.json()) as { id: string };
  return project.id;
}

bot.command("start", (ctx) =>
  ctx.reply(
    "vecnavec Orchestrator bot. Send me a spec (TZ) as a message, or upload a .md file, and I'll plan + build it. Your Telegram id must be allowlisted.",
  ),
);

// Uploaded .md/.txt document → spec.
bot.on("message:document", async (ctx) => {
  if (!authorized(ctx)) return ctx.reply("Not authorized.");
  const doc = ctx.message.document;
  const nameOk = /\.(md|txt)$/i.test(doc.file_name ?? "");
  if (!nameOk) return ctx.reply("Please upload a .md or .txt spec.");
  try {
    const file = await ctx.getFile();
    const url = `https://api.telegram.org/file/bot${TOKEN}/${file.file_path}`;
    const spec = (await (await fetch(url)).text()).slice(0, MAX_SPEC);
    const id = await submitSpec((doc.file_name ?? "spec").replace(/\.(md|txt)$/i, ""), spec);
    await ctx.reply(`Project created: ${id}\nBoard: ${BOARD_URL}/projects/${id}`);
  } catch (e) {
    await ctx.reply(`Failed: ${(e as Error).message}`);
  }
});

// Plain text message → spec (first line becomes the project name).
bot.on("message:text", async (ctx) => {
  if (!authorized(ctx)) return ctx.reply("Not authorized.");
  const text = ctx.message.text;
  if (text.startsWith("/")) return; // ignore other commands
  const name = text.split("\n")[0].slice(0, 60) || "Telegram spec";
  try {
    const id = await submitSpec(name, text);
    await ctx.reply(`Project created: ${id}\nBoard: ${BOARD_URL}/projects/${id}`);
  } catch (e) {
    await ctx.reply(`Failed: ${(e as Error).message}`);
  }
});

bot.catch((err) => console.error("bot error:", err.error));

console.log(`Telegram listener starting (allowlist: ${[...ALLOWED].join(", ") || "EMPTY — nobody allowed"})`);
void bot.start();
