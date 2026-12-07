// Uploads, embeds, edit, reactions, pins, threads / forum posts, nickname, custom emoji.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DChannel } from "../src/discord.ts";
import { BOT, FakeDiscord, GOOD_TOKEN, GUILD_ID, HUMAN, IDS } from "./fake-discord.ts";

const SERVER = join(new URL("..", import.meta.url).pathname, "src/server.ts");
const WORK = mkdtempSync(join(tmpdir(), "muse-discord-extras-")); // working dir of the CLI
const ELSEWHERE = mkdtempSync(join(tmpdir(), "muse-discord-elsewhere-")); // outside it
let fake: FakeDiscord;
let n = 0;

async function cli(args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "run", SERVER, "--db", join(WORK, `s-${n}.sqlite`), ...args], {
    cwd: WORK,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      DISCORD_BOT_TOKEN: GOOD_TOKEN,
      DISCORD_API_BASE: fake.base,
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, json: () => JSON.parse(out) };
}
const posts = () => fake.requests.filter((r) => r.method === "POST" && r.path.endsWith("/messages"));

beforeEach(() => {
  fake = new FakeDiscord();
  n++;
  mkdirSync(join(WORK, "out"), { recursive: true });
  writeFileSync(join(WORK, "out/chart.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(ELSEWHERE, "secret.txt"), "nope");
});
afterEach(() => fake.stop());
afterAll(() => {
  rmSync(WORK, { recursive: true, force: true });
  rmSync(ELSEWHERE, { recursive: true, force: true });
});

describe("files and embeds", () => {
  test("send --file uploads multipart; embed can reference it via attachment://", async () => {
    const embed = JSON.stringify({ title: "Report", color: "#5865F2", image: { url: "attachment://chart.png" }, fields: [{ name: "a", value: "1" }] });
    const r = await cli(["send", "--channel", IDS.times, "--text", "see chart", "--file", "out/chart.png", "--embed", embed]);
    expect(r.code).toBe(0);
    const out = r.json();
    expect(out.attachments).toEqual([expect.objectContaining({ filename: "chart.png" })]);
    expect(fake.uploads).toEqual([{ name: "chart.png", size: 7, type: "image/png" }]);
    const body = posts()[0]!.body;
    expect(body.attachments).toEqual([{ id: 0, filename: "chart.png" }]);
    expect(body.embeds[0]).toMatchObject({ title: "Report", color: 0x5865f2, image: { url: "attachment://chart.png" } });
  });

  test("files and embeds go on the last part of a split message; embed-only works", async () => {
    await cli(["send_message", "--channel_id", IDS.times, "--content", "x".repeat(2500), "--files", "out/chart.png"]);
    const [p1, p2] = posts();
    expect(p1!.body.attachments).toBeUndefined();
    expect(p2!.body.attachments).toHaveLength(1);

    const r = await cli(["send", "--channel", IDS.times, "--embed", '[{"description":"only"},{"title":"two"}]']);
    expect(r.code).toBe(0);
    expect(posts()[2]!.body).not.toHaveProperty("content");
    expect(posts()[2]!.body.embeds).toHaveLength(2);
  });

  test("uploads outside the working dir are refused unless listed in MUSE_DISCORD_UPLOAD_DIRS (symlinks too)", async () => {
    const outside = join(ELSEWHERE, "secret.txt");
    symlinkSync(outside, join(WORK, `link-${n}.txt`));
    for (const f of [outside, `link-${n}.txt`, "../x", "missing.png"]) {
      const r = await cli(["send", "--channel", IDS.times, "--file", f]);
      expect(r.code).toBe(1);
      expect(r.json().error.code).toBe("INVALID_ARGUMENT");
    }
    expect(fake.uploads).toEqual([]);
    expect((await cli(["send", "--channel", IDS.times, "--file", outside], { MUSE_DISCORD_UPLOAD_DIRS: ELSEWHERE })).code).toBe(0);
  });

  test("bad embed JSON / invalid embed are INVALID_ARGUMENT; nothing to send is rejected", async () => {
    for (const args of [
      ["send", "--channel", IDS.times, "--embed", "{nope"],
      ["send", "--channel", IDS.times, "--embed", '{"color":"blue"}'],
      ["send", "--channel", IDS.times],
      ["send_message", "--channel_id", IDS.times],
    ]) {
      const r = await cli(args);
      expect(r.code).toBe(1);
      expect(r.json().error.code).toBe("INVALID_ARGUMENT");
    }
    expect(posts()).toEqual([]);
  });
});

describe("edit / reactions / pins", () => {
  test("edit_message changes own content and embeds", async () => {
    const mine = fake.post(IDS.times, BOT, "draft");
    const r = await cli(["edit_message", "--channel_id", IDS.times, "--message_id", mine.id, "--content", "final", "--embeds", '{"title":"t"}']);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ message_id: mine.id, channel_id: IDS.times });
    expect(r.json().edited_timestamp).toBeString();
    expect(mine.content).toBe("final");
    expect(mine.embeds).toEqual([{ title: "t" }]);

    const theirs = fake.post(IDS.times, HUMAN, "x");
    expect((await cli(["edit_message", "--channel_id", IDS.times, "--message_id", theirs.id, "--content", "y"])).json().error.code).toBe("FORBIDDEN");
    expect((await cli(["edit_message", "--channel_id", IDS.times, "--message_id", mine.id])).json().error.code).toBe("INVALID_ARGUMENT");
  });

  test("remove_reaction removes the bot's own reaction (custom emoji forms accepted)", async () => {
    const m = fake.post(IDS.times, HUMAN, "x");
    await cli(["add_reaction", "--channel_id", IDS.times, "--message_id", m.id, "--emoji", "<:party:800000000000000001>"]);
    expect(fake.reactions).toHaveLength(1);
    const r = await cli(["remove_reaction", "--channel_id", IDS.times, "--message_id", m.id, "--emoji", "<:party:800000000000000001>"]);
    expect(r.code).toBe(0);
    expect(fake.reactions).toEqual([]);
    expect(fake.requests.at(-1)!.path).toEndWith("/reactions/party%3A800000000000000001/@me");
  });

  test("pin and unpin", async () => {
    const m = fake.post(IDS.times, HUMAN, "important");
    expect((await cli(["pin_message", "--channel_id", IDS.times, "--message_id", m.id])).json()).toEqual({ ok: true });
    expect(fake.pins.has(m.id)).toBe(true);
    await cli(["unpin_message", "--channel_id", IDS.times, "--message_id", m.id]);
    expect(fake.pins.has(m.id)).toBe(false);
  });
});

describe("threads and forum posts", () => {
  test("thread from a message; a second attempt reuses it (Discord 160004)", async () => {
    const m = fake.post(IDS.times, HUMAN, "discuss");
    const r1 = (await cli(["create_thread", "--channel_id", IDS.times, "--message_id", m.id, "--name", "topic", "--content", "first"])).json();
    expect(r1).toMatchObject({ thread_id: m.id, parent_id: IDS.times, name: "topic", type: "public_thread" });
    expect(fake.messages.get(m.id)![0]!.content).toBe("first");
    const r2 = (await cli(["create_thread", "--channel_id", IDS.times, "--message_id", m.id, "--name", "again"])).json();
    expect(r2).toMatchObject({ thread_id: m.id, already_existed: true });
  });

  test("standalone private thread", async () => {
    const r = (await cli(["create_thread", "--channel_id", IDS.times, "--name", "secret", "--private", "--auto_archive_minutes", "60"])).json();
    expect(r.type).toBe("private_thread");
    expect(fake.requests.find((x) => x.path === `/channels/${IDS.times}/threads`)!.body).toEqual({ name: "secret", type: 12, auto_archive_duration: 60 });
  });

  test("forum post carries content, tags and files in one request", async () => {
    const forum: DChannel = { id: fake.nextId(), type: 15, name: "forum", guild_id: GUILD_ID, permission_overwrites: [] };
    fake.channels.push(forum);
    expect((await cli(["create_thread", "--channel_id", forum.id, "--name", "post"])).json().error.code).toBe("INVALID_ARGUMENT");
    const r = await cli(["create_thread", "--channel_id", forum.id, "--name", "post", "--content", "body", "--applied_tags", "1", "--files", "out/chart.png"]);
    expect(r.code).toBe(0);
    expect(r.json()).toMatchObject({ parent_id: forum.id, name: "post" });
    const req = fake.requests.find((x) => x.path === `/channels/${forum.id}/threads`)!;
    expect(req.body).toMatchObject({ name: "post", applied_tags: ["1"], message: { content: "body", attachments: [{ id: 0, filename: "chart.png" }] } });
    expect(fake.uploads).toHaveLength(1);
  });

  test("send --thread-id must belong to --channel when both are given", async () => {
    const th = fake.createThread(IDS.times, "t");
    expect((await cli(["send", "--channel", IDS.times, "--thread-id", th.id, "--text", "ok"])).json().channel_id).toBe(th.id);
    const r = await cli(["send", "--channel", IDS.botSecret, "--thread-id", th.id, "--text", "wrong"]);
    expect(r.code).toBe(1);
    expect(r.json().error.message).toContain("does not belong");
  });
});

describe("guild", () => {
  test("set_nickname sets and resets", async () => {
    expect((await cli(["set_nickname", "--nick", "Muse"])).json()).toEqual({ guild_id: GUILD_ID, nick: "Muse" });
    expect((await cli(["set_nickname", "--nick", ""])).json().nick).toBeNull();
    expect(fake.nick).toBeNull();
  });

  test("list_emojis gives usage and reaction forms", async () => {
    const r = (await cli(["list_emojis"])).json();
    expect(r.emojis).toEqual([
      { id: "800000000000000001", name: "party", animated: false, available: true, usage: "<:party:800000000000000001>", reaction: "party:800000000000000001" },
      { id: "800000000000000002", name: "dance", animated: true, available: true, usage: "<a:dance:800000000000000002>", reaction: "dance:800000000000000002" },
    ]);
  });
});

describe("direct messages", () => {
  const ALICE = { id: "900000000000000101", username: "alice", global_name: "Alice" };
  const ALINA = { id: "900000000000000102", username: "alina", global_name: "Alina" };
  const OUTSIDER = { id: "900000000000000199", username: "stranger" };
  beforeEach(() => {
    fake.addMember(ALICE, "Ally");
    fake.addMember(ALINA);
    fake.users.set(OUTSIDER.id, OUTSIDER); // known user, not a guild member
  });

  test("send --user by id or by exact name opens a DM and posts there", async () => {
    const r1 = (await cli(["send", "--user", ALICE.id, "--text", "hi"])).json();
    expect(r1).toMatchObject({ user_id: ALICE.id, user_name: "Ally" });
    expect(fake.dms[0]!.id).toBe(r1.channel_id);
    expect(fake.messages.get(r1.channel_id)![0]!.content).toBe("hi");

    const r2 = (await cli(["send", "--user", "@alice", "--text", "again"])).json();
    expect(r2.channel_id).toBe(r1.channel_id); // same DM channel
    expect((await cli(["send_dm", "--user", "Ally", "--content", "by nick"])).json().user_id).toBe(ALICE.id);
  });

  test("the DM channel can be checked like any channel", async () => {
    const dm = (await cli(["send", "--user", ALICE.id, "--text", "ping"])).json().channel_id;
    await cli(["check", "--channel", dm]);
    fake.post(dm, ALICE, "pong");
    const r = (await cli(["check", "--channel", dm])).json();
    expect(r.channels[0]).toMatchObject({ channel_type: "dm", new_count: 1 });
  });

  test("ambiguous names list candidates; non-members and refused DMs fail cleanly", async () => {
    const amb = (await cli(["send", "--user", "ali", "--text", "x"])).json().error;
    expect(amb.code).toBe("INVALID_ARGUMENT");
    expect(amb.message).toContain(ALICE.id);
    expect(amb.message).toContain(ALINA.id);

    expect((await cli(["send", "--user", OUTSIDER.id, "--text", "x"])).json().error.code).toBe("NOT_FOUND");
    expect((await cli(["send", "--user", "nobody", "--text", "x"])).json().error.code).toBe("NOT_FOUND");
    expect((await cli(["send", "--user", ALICE.id, "--channel", IDS.times, "--text", "x"])).json().error.code).toBe("INVALID_ARGUMENT");

    fake.noDms.add(ALINA.id);
    const refused = (await cli(["send", "--user", ALINA.id, "--text", "x"])).json().error;
    expect(refused).toMatchObject({ code: "FORBIDDEN", discord_code: 50007 });
    expect(refused.message).toContain("do not accept DMs");
    expect(fake.dms.flatMap((d) => fake.messages.get(d.id)!)).toEqual([]);
  });

  test("find_members", async () => {
    const r = (await cli(["find_members", "--query", "ali"])).json();
    expect(r.members.map((m: any) => m.user_id).sort()).toEqual([ALICE.id, ALINA.id]);
    expect(r.members.find((m: any) => m.user_id === ALICE.id)).toEqual({ user_id: ALICE.id, username: "alice", display_name: "Ally", nick: "Ally", is_bot: false });
  });
});
