#!/usr/bin/env bun
// Entry point.
//   bun run start                  -> MCP server over stdio (stdout = JSON-RPC only)
//   bun run start <tool> [args]    -> run one tool, print JSON to stdout, exit
//   bun run start listen           -> stay on the Gateway, append triggers to a JSONL spool
//   bun run start check|ack|send   -> one-shot commands for cron / scripts (see commands.ts)
//   --db <path> (anywhere in argv) -> state DB at any path (also MUSE_DISCORD_DB_PATH)
// Logs always go to stderr.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { StateDB } from "./db.ts";
import { DiscordClient, ToolError } from "./discord.ts";
import { WithImages, type ToolDef } from "./tools.ts";
import { readFileSync } from "node:fs";
import { resolveAnyPath, resolveInsideCwd } from "./paths.ts";
import { createCommands, type CommandDef } from "./commands.ts";
import { createRuntime } from "./tools.ts";

// Keep stdout clean: route console.log / info to stderr
console.log = console.error;
console.info = console.error;

const TOKEN = process.env.DISCORD_BOT_TOKEN?.trim() || undefined;
const DEFAULT_GUILD_ID = process.env.DISCORD_MCP_DEFAULT_GUILD_ID?.trim() || "1513823779124416582";

/**
 * State DB path. An explicit --db / MUSE_DISCORD_DB_PATH may point anywhere (for scripts run from other directories);
 * otherwise side effects stay confined to the working directory (DISCORD_MCP_DB, default ./data/state.sqlite).
 */
function resolveDbPath(flag: string | undefined): string {
  const explicit = flag ?? (process.env.MUSE_DISCORD_DB_PATH?.trim() || undefined);
  if (explicit) return resolveAnyPath(explicit);
  return resolveInsideCwd(process.env.DISCORD_MCP_DB?.trim() || "./data/state.sqlite", "DISCORD_MCP_DB");
}

/** Remove `--db <path>` / `--db=<path>` from argv (it is global, valid before or after the command). */
function takeDbFlag(argv: string[]): { argv: string[]; db?: string } {
  const rest: string[] = [];
  let db: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--db") {
      db = argv[++i];
      if (!db) fail(new ToolError("INVALID_ARGUMENT", "missing value for --db"));
    } else if (a.startsWith("--db=")) db = a.slice(5);
    else rest.push(a);
  }
  return { argv: rest, db };
}

function fail(err: ToolError): never {
  process.stdout.write(JSON.stringify(err.toJSON()) + "\n");
  process.exit(1);
}

function toError(e: unknown): ToolError {
  if (e instanceof ToolError) return e;
  if (e instanceof z.ZodError) return new ToolError("INVALID_ARGUMENT", z.prettifyError(e));
  return new ToolError("INTERNAL_ERROR", (e as Error)?.message ?? String(e));
}

interface RunResult {
  ok: boolean;
  text: string;
  images?: { path: string; mimeType: string }[];
}

async function runTool(tool: ToolDef, args: unknown): Promise<RunResult> {
  try {
    const parsed = z.object(tool.inputSchema).strict().parse(args ?? {});
    const out = await tool.handler(parsed);
    if (out instanceof WithImages) return { ok: true, text: JSON.stringify(out.data), images: out.images };
    return { ok: true, text: JSON.stringify(out) };
  } catch (e) {
    const err = toError(e);
    console.error(`[tool] ${err.code}: ${err.message}`);
    return { ok: false, text: JSON.stringify(err.toJSON()) };
  }
}

// ---- CLI ----

function unwrap(s: z.ZodType): z.ZodType {
  return s instanceof z.ZodOptional ? unwrap(s.unwrap() as z.ZodType) : s;
}

function jsonFlag(key: string, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch (e) {
    throw new ToolError("INVALID_ARGUMENT", `--${key.replaceAll("_", "-")}: invalid JSON (${(e as Error).message})`);
  }
}

/** Parse `--key value` flags (or a single JSON object) using the tool's schema for types. */
function parseCliArgs(tool: { inputSchema: z.ZodRawShape }, argv: string[]): Record<string, unknown> {
  if (argv.length === 1 && argv[0]!.trim().startsWith("{")) return JSON.parse(argv[0]!);
  const out: Record<string, unknown> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    if (!flag.startsWith("--")) throw new ToolError("INVALID_ARGUMENT", `unexpected argument: ${flag}`);
    let key = flag.slice(2);
    let value: string | undefined;
    const eq = key.indexOf("=");
    if (eq >= 0) [key, value] = [key.slice(0, eq), key.slice(eq + 1)];
    key = key.replaceAll("-", "_");
    const schema = tool.inputSchema[key];
    if (!schema) throw new ToolError("INVALID_ARGUMENT", `unknown option: --${key}`);
    const base = unwrap(schema as z.ZodType);
    if (base instanceof z.ZodBoolean) {
      if (value === undefined && (argv[i + 1] === "true" || argv[i + 1] === "false")) value = argv[++i];
      out[key] = value === undefined ? true : value === "true";
      continue;
    }
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined) throw new ToolError("INVALID_ARGUMENT", `missing value for --${key}`);
    }
    if (base instanceof z.ZodNumber) out[key] = Number(value);
    else if (base instanceof z.ZodArray) {
      // Arrays of objects (e.g. embeds) take JSON (an object or an array); others are comma-separated
      const items = unwrap(base.element as z.ZodType) instanceof z.ZodObject ? [jsonFlag(key, value)].flat() : value.split(",").filter(Boolean);
      out[key] = [...((out[key] as unknown[]) ?? []), ...items];
    } else if (base instanceof z.ZodObject) out[key] = jsonFlag(key, value);
    else out[key] = value;
  }
  return out;
}

function usage(tools: Record<string, ToolDef>, commands: Record<string, CommandDef>): string {
  const lines = [
    "Usage: muse-discord [--db <path>] <command|tool> [--option value ...] | [JSON]",
    "       muse-discord             (MCP stdio server)",
    "       muse-discord listen      (Gateway listener -> wake spool)",
  ];
  const list = (title: string, defs: Record<string, { description: string; inputSchema: z.ZodRawShape }>) => {
    lines.push("", title);
    for (const [name, t] of Object.entries(defs)) {
      const opts = Object.entries(t.inputSchema).map(([k, s]) => {
        const flag = `--${k.replaceAll("_", "-")}`;
        return (s as z.ZodType).isOptional() ? `[${flag}]` : flag;
      });
      lines.push(`  ${name} ${opts.join(" ")}`.trimEnd(), `      ${t.description}`);
    }
  };
  list("Commands (CLI only):", Object.fromEntries(Object.entries(commands).filter(([n]) => n !== "poll")));
  list("Tools (CLI and MCP):", tools);
  return lines.join("\n");
}

// ---- main ----

const parsedArgv = takeDbFlag(process.argv.slice(2));
const argv = parsedArgv.argv;

// listen is CLI-only and must not open the SQLite DB (watermarks stay untouched)
if (argv[0] === "listen") {
  const { runListen } = await import("./listen.ts");
  await runListen();
}

const db = new StateDB(resolveDbPath(parsedArgv.db));
const discord = new DiscordClient(TOKEN);
const runtime = createRuntime({ db, discord, defaultGuildId: DEFAULT_GUILD_ID });
const tools = runtime.tools;
const commands = createCommands({ db, discord, defaultGuildId: DEFAULT_GUILD_ID, runtime });

if (argv.length > 0) {
  const [name, ...rest] = argv;
  if (name === "help" || name === "--help" || name === "-h") {
    process.stdout.write(usage(tools, commands) + "\n");
    process.exit(0);
  }
  const command = commands[name!];
  if (command) {
    let text: string;
    let code: number;
    try {
      const parsed = z.object(command.inputSchema).strict().parse(parseCliArgs(command, rest));
      const r = await command.run(parsed);
      [text, code] = [JSON.stringify(r.data), r.exitCode];
    } catch (e) {
      const err = toError(e);
      console.error(`[${name}] ${err.code}: ${err.message}`);
      [text, code] = [JSON.stringify(err.toJSON()), 1];
    }
    db.close();
    process.stdout.write(text + "\n");
    process.exit(code);
  }
  const tool = tools[name!];
  let result: RunResult;
  if (!tool) {
    result = { ok: false, text: JSON.stringify(new ToolError("INVALID_ARGUMENT", `unknown tool: ${name} (try: help)`).toJSON()) };
  } else {
    try {
      result = await runTool(tool, parseCliArgs(tool, rest));
    } catch (e) {
      result = { ok: false, text: JSON.stringify(toError(e).toJSON()) };
    }
  }
  db.close();
  process.stdout.write(result.text + "\n");
  process.exit(result.ok ? 0 : 1);
}

const server = new McpServer({ name: "muse-discord", version: "0.1.0" });
for (const [name, tool] of Object.entries(tools)) {
  server.registerTool(name, { description: tool.description, inputSchema: tool.inputSchema }, async (args: unknown) => {
    const r = await runTool(tool, args);
    const images = (r.images ?? []).map((img) => ({
      type: "image" as const,
      data: readFileSync(img.path).toString("base64"),
      mimeType: img.mimeType,
    }));
    return { ...(r.ok ? {} : { isError: true }), content: [{ type: "text" as const, text: r.text }, ...images] };
  });
}

await server.connect(new StdioServerTransport());
console.error(`[muse-discord] MCP server started (default guild ${DEFAULT_GUILD_ID}, token ${TOKEN ? "set" : "MISSING"})`);

const shutdown = () => {
  try {
    db.close();
  } finally {
    process.exit(0);
  }
};
process.stdin.on("end", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
