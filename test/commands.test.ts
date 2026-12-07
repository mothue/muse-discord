// One-shot commands for cron / scripts: check (poll), ack, send, --db, and the bundled build.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOT, FakeDiscord, GOOD_TOKEN, HUMAN, IDS } from "./fake-discord.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const SERVER = join(ROOT, "src/server.ts");
// Outside the repo on purpose: --db / MUSE_DISCORD_DB_PATH must work from any directory
const OUTSIDE = mkdtempSync(join(tmpdir(), "muse-discord-test-"));
const EXIT_EMPTY = 3;
let fake: FakeDiscord;
let dbPath: string;
let n = 0;

interface Opts {
  token?: string;
  env?: Record<string, string>;
  stdin?: string;
  cwd?: string;
  entry?: string;
  noDbFlag?: boolean;
}

async function cli(args: string[], o: Opts = {}) {
  const cwd = o.cwd ?? OUTSIDE;
  const proc = Bun.spawn([process.execPath, "run", o.entry ?? SERVER, ...(o.noDbFlag ? [] : ["--db", dbPath]), ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      DISCORD_BOT_TOKEN: o.token ?? GOOD_TOKEN,
      DISCORD_API_BASE: fake.base,
      ...o.env,
    },
    stdin: o.stdin !== undefined ? new Blob([o.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  const code = await proc.exited;
  return { code, out, json: () => JSON.parse(out) };
}

const check = (args: string[] = [], o?: Opts) => cli(["check", "--channel", IDS.times, ...args], o);

beforeEach(() => {
  fake = new FakeDiscord();
  dbPath = join(OUTSIDE, `state-${n++}.sqlite`);
});
afterEach(() => fake.stop());
afterAll(() => rmSync(OUTSIDE, { recursive: true, force: true }));

describe("check", () => {
  test("first run initializes without backlog; empty is exit 0, or 3 with --exit-nonzero-on-empty", async () => {
    const r = await check();
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ status: "empty", new_count: 0, channels: [], initialized_channels: [IDS.times] });
    expect((await check(["--exit-nonzero-on-empty"])).code).toBe(EXIT_EMPTY);
  });

  test("new messages: JSON with channel info + messages, exit 0, watermark advanced", async () => {
    await check();
    const m = fake.post(IDS.times, HUMAN, "hello", undefined, {
      attachments: [{ id: "777", filename: "a.png", content_type: "image/png", size: 10 }],
    });
    const r = await check(["--exit-nonzero-on-empty"]);
    expect(r.code).toBe(0);
    const out = r.json();
    expect(out).toMatchObject({ status: "new", new_count: 1, acked: true });
    expect(out.channels[0]).toMatchObject({
      channel_id: IDS.times,
      channel_name: "times-mose",
      channel_type: "text",
      parent_id: IDS.category,
      new_count: 1,
      truncated: false,
      ack_to: m.id,
    });
    const msg = out.channels[0].messages[0];
    expect(msg).toMatchObject({ id: m.id, content: "hello", thread_id: null, author: { id: HUMAN.id, name: "Mose", is_bot: false } });
    expect(msg.attachments[0]).toMatchObject({ id: "777", filename: "a.png" });
    expect(typeof msg.timestamp).toBe("string");

    expect((await check(["--exit-nonzero-on-empty"])).code).toBe(EXIT_EMPTY);
  });

  test("only the bot's own messages counts as empty (and they are passed over)", async () => {
    await check();
    fake.post(IDS.times, BOT, "me");
    const r = await check(["--exit-nonzero-on-empty"]);
    expect(r.code).toBe(EXIT_EMPTY);
    expect(r.json().status).toBe("empty");
    fake.post(IDS.times, HUMAN, "you");
    const r2 = await check();
    expect(r2.json().channels[0].messages.map((x: any) => x.content)).toEqual(["you"]);
  });

  test("--peek leaves the watermark; ack --from <file> confirms it", async () => {
    await check();
    fake.post(IDS.times, HUMAN, "a");
    const peek1 = await check(["--peek"]);
    expect(peek1.json().acked).toBe(false);
    const peek2 = await check(["--peek"]);
    expect(peek2.json().new_count).toBe(1);

    const file = join(OUTSIDE, `peek-${n}.json`);
    writeFileSync(file, peek2.out);
    const ack = await cli(["ack", "--from", file]);
    expect(ack.code).toBe(0);
    expect(ack.json().acked[0]).toMatchObject({ channel_id: IDS.times, last_read_message_id: peek2.json().channels[0].ack_to, moved: true });
    expect((await check(["--exit-nonzero-on-empty"])).code).toBe(EXIT_EMPTY);
  });

  test("ack --from - reads stdin", async () => {
    await check();
    fake.post(IDS.times, HUMAN, "a");
    const peek = await check(["--peek"]);
    expect((await cli(["ack", "--from", "-"], { stdin: peek.out })).code).toBe(0);
    expect((await check(["--exit-nonzero-on-empty"])).code).toBe(EXIT_EMPTY);
  });

  test("--limit truncates and only advances to the last printed message", async () => {
    await check();
    for (const t of ["1", "2", "3"]) fake.post(IDS.times, HUMAN, t);
    const r = await check(["--limit", "2"]);
    expect(r.json().channels[0]).toMatchObject({ new_count: 2, truncated: true });
    expect((await check()).json().channels[0].messages.map((x: any) => x.content)).toEqual(["3"]);
  });

  test("--threads picks up active threads under the given channels, with thread_id", async () => {
    await check(["--threads"]);
    const th = fake.createThread(IDS.times, "topic");
    fake.post(th.id, HUMAN, "in thread");
    const r = await check(["--threads"]);
    const chan = r.json().channels.find((c: any) => c.channel_id === th.id);
    expect(chan).toMatchObject({ channel_type: "public_thread", parent_id: IDS.times });
    expect(chan.messages[0]).toMatchObject({ content: "in thread", thread_id: th.id });
  });

  test("channels come from MUSE_DISCORD_CHANNEL_IDS, else the whole guild", async () => {
    const env = { MUSE_DISCORD_CHANNEL_IDS: IDS.times };
    expect((await cli(["check"], { env })).json().initialized_channels).toEqual([IDS.times]);

    dbPath = join(OUTSIDE, `state-guild-${n++}.sqlite`);
    const g = (await cli(["check"])).json();
    expect(g.initialized_channels).toContain(IDS.times);
    expect(g.initialized_channels).toContain(IDS.botSecret);
    expect(g.skipped_channels.map((s: any) => s.channel_id)).toContain(IDS.secret);
  });

  test("poll is an alias; inaccessible channels are skipped, not fatal", async () => {
    const r = await cli(["poll", "--channel", `${IDS.times},999999999999999999`]);
    expect(r.code).toBe(0);
    expect(r.json().skipped_channels).toEqual([{ channel_id: "999999999999999999", channel_name: "", reason: "not_found" }]);
  });

  test("errors exit 1, distinct from empty", async () => {
    const r = await check(["--exit-nonzero-on-empty"], { token: "dummy" });
    expect(r.code).toBe(1);
    expect(r.json().error.code).toBe("UNAUTHORIZED");
    expect((await cli(["check", "--channel", "abc"])).code).toBe(1);
  });
});

describe("ack", () => {
  test("--up-to and --latest; never moves backwards", async () => {
    await check();
    const a = fake.post(IDS.times, HUMAN, "a");
    const b = fake.post(IDS.times, HUMAN, "b");
    expect((await cli(["ack", "--channel", IDS.times, "--up-to", a.id])).json().acked[0].last_read_message_id).toBe(a.id);
    expect((await check()).json().channels[0].messages.map((x: any) => x.content)).toEqual(["b"]);
    const back = (await cli(["ack", "--channel", IDS.times, "--up-to", a.id])).json().acked[0];
    expect(back).toMatchObject({ last_read_message_id: b.id, moved: false });
    fake.post(IDS.times, HUMAN, "c");
    await cli(["ack", "--channel", IDS.times, "--latest"]);
    expect((await check()).json().status).toBe("empty");
  });

  test("requires exactly one mode", async () => {
    for (const args of [["ack", "--channel", IDS.times], ["ack", "--channel", IDS.times, "--latest", "--up-to", "1"], ["ack", "--up-to", "1"]]) {
      const r = await cli(args);
      expect(r.code).toBe(1);
      expect(r.json().error.code).toBe("INVALID_ARGUMENT");
    }
  });
});

describe("send", () => {
  test("prints {message_id, channel_id}", async () => {
    const r = await cli(["send", "--channel", IDS.times, "--text", "hi"]);
    expect(r.code).toBe(0);
    const out = r.json();
    expect(Object.keys(out).sort()).toEqual(["channel_id", "message_id"]);
    expect(out.channel_id).toBe(IDS.times);
    expect(fake.messages.get(IDS.times)!.at(-1)).toMatchObject({ id: out.message_id, content: "hi" });
  });

  test("--reply-to replies without pinging; --thread-id posts into the thread", async () => {
    const orig = fake.post(IDS.times, HUMAN, "q");
    await cli(["send", "--channel", IDS.times, "--reply-to", orig.id, "--text", "a"]);
    const body = fake.requests.find((x) => x.method === "POST")!.body;
    expect(body.message_reference).toMatchObject({ message_id: orig.id, channel_id: IDS.times });
    expect(body.allowed_mentions.replied_user).toBe(false);

    const th = fake.createThread(IDS.times, "t");
    const r = await cli(["send", "--thread-id", th.id, "--text", "in thread"]);
    expect(r.json().channel_id).toBe(th.id);
  });

  test("--text - reads stdin; long text reports message_ids", async () => {
    const r = await cli(["send", "--channel", IDS.times, "--text", "-"], { stdin: "x".repeat(2500) + "\n" });
    const out = r.json();
    expect(out.message_ids).toHaveLength(2);
    expect(out.message_id).toBe(out.message_ids[0]);
  });

  test("needs a target and text", async () => {
    expect((await cli(["send", "--text", "x"])).json().error.code).toBe("INVALID_ARGUMENT");
    expect((await cli(["send", "--channel", IDS.times])).code).toBe(1);
    expect(fake.requests.filter((x) => x.method === "POST")).toEqual([]);
  });
});

describe("DB location", () => {
  test("MUSE_DISCORD_DB_PATH works from another directory, like --db", async () => {
    const env = { MUSE_DISCORD_DB_PATH: dbPath };
    await check([], { env, noDbFlag: true });
    fake.post(IDS.times, HUMAN, "x");
    // same DB through --db sees the watermark set via the env var
    expect((await check()).json().new_count).toBe(1);
  });

  test("without --db, DISCORD_MCP_DB is still confined to the working directory", async () => {
    const r = await cli(["whoami"], { noDbFlag: true, env: { DISCORD_MCP_DB: "../escape.sqlite" } });
    expect(r.code).toBe(1);
  });

  test("bundled build runs standalone from another directory", async () => {
    const out = join(OUTSIDE, "bundle.js");
    const b = Bun.spawnSync([process.execPath, "build", join(ROOT, "src/server.ts"), "--target", "bun", "--outfile", out], { cwd: ROOT });
    expect(b.exitCode).toBe(0);
    await check([], { entry: out });
    fake.post(IDS.times, HUMAN, "bundled");
    const r = await check(["--exit-nonzero-on-empty"], { entry: out });
    expect(r.code).toBe(0);
    expect(r.json().channels[0].messages[0].content).toBe("bundled");
  });
});

describe("skills/muse-discord/scripts/check.sh", () => {
  const SCRIPT = join(ROOT, "skills/muse-discord/scripts/check.sh");
  const run = (handler: string) =>
    Bun.spawn(["bash", SCRIPT], {
      cwd: OUTSIDE,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        DISCORD_BOT_TOKEN: GOOD_TOKEN,
        DISCORD_API_BASE: fake.base,
        MUSE: `${process.execPath} run ${SERVER}`,
        MUSE_DISCORD_DB_PATH: dbPath,
        MUSE_DISCORD_CHANNEL_IDS: IDS.times,
        HANDLER: handler,
      },
      stdout: "ignore",
      stderr: "ignore",
    }).exited;

  test("acks only when the handler succeeds; empty exits 0", async () => {
    expect(await run("false")).toBe(0); // first run: initialize, nothing to handle
    fake.post(IDS.times, HUMAN, "job");
    expect(await run("false")).not.toBe(0); // handler failed -> not acked
    const seen = join(OUTSIDE, `seen-${n}.json`);
    expect(await run(`tee ${seen}`)).toBe(0);
    expect(JSON.parse(await Bun.file(seen).text()).channels[0].messages[0].content).toBe("job");
    expect(await run("false")).toBe(0); // acked -> empty, handler not called
  });
});
