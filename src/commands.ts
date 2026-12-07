// One-shot commands for cron / scripts: check (alias poll), ack, send.
// CLI only (not exposed over MCP): their contract includes exit codes.

import { readFileSync } from "node:fs";
import { z } from "zod";
import type { StateDB } from "./db.ts";
import { ChannelTypeName, MESSAGEABLE_TYPES, Permissions, THREAD_TYPES, ToolError, maxId, snowflakeFromTime, type DChannel, type DiscordClient, type DMessage } from "./discord.ts";
import { embedSchema, formatMessage, type Runtime, type ToolDef } from "./tools.ts";

/** Exit code of `check --exit-nonzero-on-empty` when there is nothing new (errors exit 1). */
export const EXIT_EMPTY = 3;

export interface CommandResult {
  data: unknown;
  exitCode: number;
}
export interface CommandDef extends Omit<ToolDef, "handler"> {
  run: (args: any) => Promise<CommandResult>;
}

interface Deps {
  db: StateDB;
  discord: DiscordClient;
  defaultGuildId: string;
  runtime: Runtime;
}

const snowflake = z.string().regex(/^\d{1,20}$/, "must be a snowflake (string of digits)");
const typeName = (t: number) => ChannelTypeName[t] ?? String(t);

interface Target {
  ch: DChannel;
  guildId: string | null;
}

/** Read a file path or "-" (stdin). */
async function readInput(src: string): Promise<string> {
  return src === "-" ? await Bun.stdin.text() : readFileSync(src, "utf8");
}

export function createCommands({ db, discord, defaultGuildId, runtime }: Deps): Record<string, CommandDef> {
  const { me, resolveChannels, namesFor, fetchAfter, sendChunks, sendDm } = runtime;

  /** Explicit channel ids -> targets (inaccessible ones are reported as skipped). */
  async function explicitTargets(ids: string[], withThreads: boolean, skipped: object[]): Promise<Target[]> {
    const targets: Target[] = [];
    for (const id of [...new Set(ids)]) {
      try {
        const ch = await discord.channel(id);
        if (!MESSAGEABLE_TYPES.has(ch.type)) {
          skipped.push({ channel_id: id, channel_name: ch.name ?? "", reason: "not_messageable" });
          continue;
        }
        targets.push({ ch, guildId: ch.guild_id ?? null });
      } catch (e) {
        if (e instanceof ToolError && (e.code === "FORBIDDEN" || e.code === "NOT_FOUND")) {
          skipped.push({ channel_id: id, channel_name: "", reason: e.code === "FORBIDDEN" ? "forbidden" : "not_found" });
          continue;
        }
        throw e;
      }
    }
    if (withThreads) {
      const parents = new Set(targets.map((t) => t.ch.id));
      const guilds = new Set(targets.map((t) => t.guildId).filter((g): g is string => !!g));
      for (const gid of guilds) {
        const { threads } = await discord.activeThreads(gid).catch((e) => {
          if (e instanceof ToolError && e.code === "FORBIDDEN") return { threads: [] as DChannel[] };
          throw e;
        });
        for (const th of threads) {
          if (th.parent_id && parents.has(th.parent_id) && !parents.has(th.id)) targets.push({ ch: th, guildId: gid });
        }
      }
    }
    return targets;
  }

  async function guildTargets(guildId: string, botId: string, skipped: object[]): Promise<Target[]> {
    const { visible, excluded } = await resolveChannels(guildId, botId);
    for (const e of excluded) skipped.push({ channel_id: e.id, channel_name: e.name, reason: e.reason });
    const targets: Target[] = [];
    for (const ch of visible) {
      if (!MESSAGEABLE_TYPES.has(ch.type)) continue;
      if (!(ch.perms & Permissions.READ_MESSAGE_HISTORY)) {
        skipped.push({ channel_id: ch.id, channel_name: ch.name ?? "", reason: "no_read_history_permission" });
        continue;
      }
      targets.push({ ch, guildId });
    }
    return targets;
  }

  const check: CommandDef = {
    description:
      "Check for new messages after each channel's watermark (one shot, for cron). Prints JSON; exit 0. " +
      `With --exit-nonzero-on-empty, exits ${EXIT_EMPTY} when nothing new (errors exit 1). ` +
      "Advances the watermark to what it printed unless --peek (then confirm later with ack). " +
      "Channels: --channel (repeatable / comma-separated), else MUSE_DISCORD_CHANNEL_IDS, else every readable channel of --guild (default guild).",
    inputSchema: {
      channel: z.array(snowflake).optional().describe("Channel or thread ids"),
      guild: snowflake.optional().describe("Scan every readable channel + active thread of this guild"),
      threads: z.boolean().optional().describe("With --channel: also check active threads under those channels"),
      peek: z.boolean().optional().describe("Do not advance watermarks (first-time initialization is still saved)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max messages per channel (default 50)"),
      include_own: z.boolean().optional().describe("Include the bot's own messages (default false)"),
      exit_nonzero_on_empty: z.boolean().optional().describe(`Exit ${EXIT_EMPTY} when there is nothing new`),
    },
    run: async (a: {
      channel?: string[];
      guild?: string;
      threads?: boolean;
      peek?: boolean;
      limit?: number;
      include_own?: boolean;
      exit_nonzero_on_empty?: boolean;
    }) => {
      const limit = a.limit ?? 50;
      const peek = a.peek ?? false;
      const bot = await me();
      const skipped: object[] = [];

      let channelIds = a.channel ?? [];
      if (channelIds.length === 0 && !a.guild) {
        channelIds = (process.env.MUSE_DISCORD_CHANNEL_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
        for (const id of channelIds) snowflake.parse(id);
      }
      const targets =
        channelIds.length > 0
          ? await explicitTargets(channelIds, a.threads ?? false, skipped)
          : await guildTargets(a.guild ?? defaultGuildId, bot.id, skipped);

      // Shared with list_unread: channels created after watching started are read from their first message.
      const baselines = new Map<string, string | null>();
      const baseline = (gid: string) => {
        if (!baselines.has(gid)) baselines.set(gid, db.getMeta(`guild_baseline:${gid}`));
        return baselines.get(gid)!;
      };

      const initialized: string[] = [];
      const channels: unknown[] = [];
      let total = 0;

      for (const { ch, guildId } of targets) {
        const name = ch.name ?? "";
        let watermark = db.getReadState(ch.id)?.last_read_message_id;
        if (watermark === undefined) {
          const base = guildId ? baseline(guildId) : null;
          if (base !== null && BigInt(ch.id) > BigInt(base)) {
            watermark = db.advance(ch.id, guildId, (BigInt(ch.id) - 1n).toString());
          } else {
            db.advance(ch.id, guildId, ch.last_message_id ?? ch.id);
            initialized.push(ch.id);
            continue;
          }
        }
        if (!ch.last_message_id || BigInt(ch.last_message_id) <= BigInt(watermark)) continue;

        let fetched: DMessage[];
        let capped: boolean;
        try {
          ({ messages: fetched, capped } = await fetchAfter(ch.id, watermark));
        } catch (e) {
          if (e instanceof ToolError && (e.code === "FORBIDDEN" || e.code === "NOT_FOUND")) {
            skipped.push({ channel_id: ch.id, channel_name: name, reason: e.code === "FORBIDDEN" ? "forbidden" : "not_found" });
            continue;
          }
          throw e;
        }

        // Walk oldest first; ack_to = last message covered by this output (own messages are passed over, not lost).
        const picked: DMessage[] = [];
        let ackTo: string | null = null;
        let truncated = capped;
        for (const m of fetched) {
          const own = m.author.id === bot.id;
          if (own && !(a.include_own ?? false)) {
            ackTo = m.id;
            continue;
          }
          if (picked.length >= limit) {
            truncated = true;
            break;
          }
          picked.push(m);
          ackTo = m.id;
        }
        if (!peek && ackTo) db.advance(ch.id, guildId, ackTo);
        if (picked.length === 0) continue;

        const names = await namesFor(ch.id, picked);
        const threadId = THREAD_TYPES.has(ch.type) ? ch.id : null;
        total += picked.length;
        channels.push({
          channel_id: ch.id,
          channel_name: name,
          channel_type: typeName(ch.type),
          guild_id: guildId,
          parent_id: ch.parent_id ?? null,
          new_count: picked.length,
          truncated,
          previous_watermark: watermark,
          ack_to: ackTo,
          messages: picked.map((m) => {
            const { author_id, author_name, author_is_bot, ...rest } = formatMessage(m, bot.id, names);
            return { ...rest, author: { id: author_id, name: author_name, is_bot: author_is_bot }, thread_id: threadId };
          }),
        });
      }

      for (const gid of new Set(targets.map((t) => t.guildId))) {
        if (gid && baseline(gid) === null) db.setMeta(`guild_baseline:${gid}`, snowflakeFromTime(Date.now()));
      }

      const empty = total === 0;
      return {
        data: {
          status: empty ? "empty" : "new",
          new_count: total,
          acked: !peek,
          channels,
          initialized_channels: initialized,
          skipped_channels: skipped,
        },
        exitCode: empty && a.exit_nonzero_on_empty ? EXIT_EMPTY : 0,
      };
    },
  };

  const ack: CommandDef = {
    description:
      "Advance watermarks (never backwards). Either --channel + --up-to <message id>, --channel + --latest, " +
      "or --from <file|-> with the JSON printed by `check --peek` (each channel to its ack_to).",
    inputSchema: {
      channel: z.array(snowflake).optional(),
      up_to: snowflake.optional().describe("Message id to advance to (single --channel)"),
      latest: z.boolean().optional().describe("Advance to the channel's latest message"),
      from: z.string().optional().describe('Path to `check --peek` output, or "-" for stdin'),
    },
    run: async (a: { channel?: string[]; up_to?: string; latest?: boolean; from?: string }) => {
      const pairs: { channel_id: string; target?: string; guild_id?: string | null }[] = [];
      const modes = [a.from !== undefined, a.up_to !== undefined, a.latest === true].filter(Boolean).length;
      if (modes !== 1) throw new ToolError("INVALID_ARGUMENT", "give exactly one of --up-to, --latest, --from");

      if (a.from !== undefined) {
        if (a.channel?.length) throw new ToolError("INVALID_ARGUMENT", "--from cannot be combined with --channel");
        let parsed: any;
        try {
          parsed = JSON.parse(await readInput(a.from));
        } catch (e) {
          throw new ToolError("INVALID_ARGUMENT", `--from: not valid JSON (${(e as Error).message})`);
        }
        if (!Array.isArray(parsed?.channels)) throw new ToolError("INVALID_ARGUMENT", "--from: expected the output of `check` (a channels array)");
        for (const c of parsed.channels) {
          if (!c?.ack_to) continue;
          pairs.push({ channel_id: snowflake.parse(c.channel_id), target: snowflake.parse(c.ack_to), guild_id: c.guild_id ?? null });
        }
      } else {
        const ids = [...new Set(a.channel ?? [])];
        if (ids.length === 0) throw new ToolError("INVALID_ARGUMENT", "--channel is required");
        if (a.up_to !== undefined && ids.length !== 1) throw new ToolError("INVALID_ARGUMENT", "--up-to takes exactly one --channel");
        for (const id of ids) pairs.push({ channel_id: id, target: a.up_to });
      }

      const acked = [];
      for (const p of pairs) {
        const prev = db.getReadState(p.channel_id);
        let guildId = p.guild_id ?? prev?.guild_id ?? null;
        let target = p.target;
        if (!target || !guildId) {
          const ch = await discord.channel(p.channel_id);
          guildId = ch.guild_id ?? guildId;
          if (!target) {
            const latest = await discord.messages(p.channel_id, { limit: 1 });
            target = latest[0] ? maxId(latest[0].id, ch.last_message_id ?? "0") : (ch.last_message_id ?? ch.id);
          }
        }
        const now = db.advance(p.channel_id, guildId, target);
        acked.push({
          channel_id: p.channel_id,
          previous: prev?.last_read_message_id ?? null,
          last_read_message_id: now,
          moved: now !== (prev?.last_read_message_id ?? null),
        });
      }
      return { data: { acked }, exitCode: 0 };
    },
  };

  const send: CommandDef = {
    description:
      "Send one message. --text - reads stdin. --file uploads (repeatable), --embed takes JSON. " +
      "--thread-id posts into a thread (with --channel, the thread must belong to it); --reply-to replies to a message there. " +
      "--user <id|name> sends a DM to that member of --guild (default guild) instead. " +
      "Prints {message_id, channel_id} (+ message_ids when split over 2000 chars, attachments when files were sent). @everyone/@here/roles never ping.",
    inputSchema: {
      channel: snowflake.optional().describe("Target channel (optional when --thread-id is given)"),
      thread_id: snowflake.optional().describe("Post into this thread"),
      user: z.string().min(1).optional().describe("DM this guild member (user id or name) instead of posting to a channel"),
      guild: snowflake.optional().describe("With --user: guild the member must belong to"),
      text: z.string().min(1).optional().describe('Message body, or "-" for stdin'),
      file: z.array(z.string().min(1)).max(10).optional().describe("File to upload (repeatable)"),
      embed: z.array(embedSchema).max(10).optional().describe('Embed JSON, e.g. {"title":"t","description":"d","color":"#5865F2"}'),
      reply_to: snowflake.optional().describe("Message id to reply to (in the target channel/thread)"),
      mention_author: z.boolean().optional().describe("Ping the replied-to author (default false)"),
      mention_users: z.array(snowflake).max(100).optional().describe("Only these user ids get pinged"),
    },
    run: async (a: {
      channel?: string;
      thread_id?: string;
      user?: string;
      guild?: string;
      text?: string;
      file?: string[];
      embed?: z.infer<typeof embedSchema>[];
      reply_to?: string;
      mention_author?: boolean;
      mention_users?: string[];
    }) => {
      const target = a.thread_id ?? a.channel;
      if (a.user && (target || a.reply_to)) throw new ToolError("INVALID_ARGUMENT", "--user cannot be combined with --channel, --thread-id or --reply-to");
      if (!target && !a.user) throw new ToolError("INVALID_ARGUMENT", "--channel, --thread-id or --user is required");
      if (a.text === undefined && !a.file?.length && !a.embed?.length) throw new ToolError("INVALID_ARGUMENT", "give --text, --file or --embed");
      const text = a.text === "-" ? (await Bun.stdin.text()).replace(/\n$/, "") : a.text;
      if (text !== undefined && !text.trim()) throw new ToolError("INVALID_ARGUMENT", "text is empty");
      if (a.thread_id && a.channel && a.thread_id !== a.channel) {
        const th = await discord.channel(a.thread_id);
        if (th.parent_id !== a.channel) throw new ToolError("INVALID_ARGUMENT", `thread ${a.thread_id} does not belong to channel ${a.channel}`);
      }
      const mentions = {
        ...(a.mention_users ? { parse: [] as string[], users: a.mention_users } : { parse: ["users"] }),
        ...(a.reply_to ? { replied_user: a.mention_author ?? false } : {}),
      };
      const ref = a.reply_to ? { message_id: a.reply_to, channel_id: target, fail_if_not_exists: true } : undefined;
      const extra = { files: a.file, embeds: a.embed };
      if (a.user) {
        const r = await sendDm(a.guild ?? defaultGuildId, a.user, text, extra);
        return {
          data: {
            message_id: r.message_id,
            channel_id: r.channel_id,
            user_id: r.user_id,
            user_name: r.user_name,
            ...(r.message_ids.length > 1 ? { message_ids: r.message_ids } : {}),
            ...(r.attachments ? { attachments: r.attachments } : {}),
          },
          exitCode: 0,
        };
      }
      const r = await sendChunks(target!, text, mentions, ref, extra);
      return {
        data: {
          message_id: r.message_id,
          channel_id: r.channel_id,
          ...(r.message_ids.length > 1 ? { message_ids: r.message_ids } : {}),
          ...(r.attachments ? { attachments: r.attachments } : {}),
        },
        exitCode: 0,
      };
    },
  };

  return { check, poll: check, ack, send };
}
