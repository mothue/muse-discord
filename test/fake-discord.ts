// Fake Discord REST server for tests (localhost only, no file side effects)
import { snowflakeFromTime, type DChannel, type DMessage, type DUser } from "../src/discord.ts";

export const GOOD_TOKEN = "good-token";
export const GUILD_ID = "1513823779124416582";
export const BOT: DUser = { id: "900000000000000001", username: "minerva-bot", bot: true };
export const HUMAN: DUser = { id: "900000000000000002", username: "mose", global_name: "Mose" };
export const BOT_ROLE = "900000000000000010";

const VIEW = 1n << 10n;
const HISTORY = 1n << 16n;
const SEND = 1n << 11n;

// Old snowflakes for channels that existed before watching started
const OLD = (n: number) => (BigInt(snowflakeFromTime(Date.UTC(2025, 0, 1))) + BigInt(n)).toString();

export interface Recorded {
  method: string;
  path: string;
  body?: any;
}

export class FakeDiscord {
  server: ReturnType<typeof Bun.serve>;
  channels: DChannel[] = [];
  threads: DChannel[] = [];
  messages = new Map<string, DMessage[]>();
  reactions: { channel: string; message: string; emoji: string }[] = [];
  requests: Recorded[] = [];
  /** Return 429 for the next N requests */
  rateLimitNext = 0;
  /** Channels that return 403 (visible by permission calc, but rejected by the API) */
  forbiddenChannels = new Set<string>();
  private seq = 0n;
  /** URL returned by GET /gateway/bot */
  gatewayUrl?: string;
  /** Users for GET /users/{id} and members for GET /guilds/{g}/members/{id} */
  users = new Map<string, DUser>();
  members = new Map<string, { roles: string[]; avatar?: string | null; nick?: string | null }>();
  /** CDN requests (path + whether an Authorization header was sent) */
  cdnRequests: { path: string; auth: boolean }[] = [];
  typing: string[] = [];
  /** Files received in multipart uploads */
  uploads: { name: string; size: number; type: string }[] = [];
  pins = new Set<string>();
  dms: DChannel[] = [];
  /** Users who refuse DMs (Discord 50007) */
  noDms = new Set<string>();
  nick: string | null = null;
  emojis = [
    { id: "800000000000000001", name: "party", animated: false, available: true },
    { id: "800000000000000002", name: "dance", animated: true, available: true },
  ];

  constructor() {
    const everyoneDeny = { id: GUILD_ID, type: 0 as const, allow: "0", deny: VIEW.toString() };
    this.channels = [
      { id: OLD(1), type: 4, name: "General", guild_id: GUILD_ID, position: 0, permission_overwrites: [] },
      { id: OLD(2), type: 0, name: "times-mose", guild_id: GUILD_ID, parent_id: OLD(1), topic: "mose's times", position: 1, permission_overwrites: [] },
      { id: OLD(3), type: 0, name: "secret", guild_id: GUILD_ID, position: 2, permission_overwrites: [everyoneDeny] },
      { id: OLD(4), type: 0, name: "bot-allowed-secret", guild_id: GUILD_ID, position: 3, permission_overwrites: [everyoneDeny, { id: BOT_ROLE, type: 0, allow: VIEW.toString(), deny: "0" }] },
      { id: OLD(5), type: 0, name: "forbidden-at-runtime", guild_id: GUILD_ID, position: 4, permission_overwrites: [] },
    ];
    for (const c of this.channels) this.messages.set(c.id, []);
    // Past messages (must not flood in on the first run)
    for (let i = 0; i < 5; i++) this.post(OLD(2), HUMAN, `old ${i}`, OLD(100 + i));

    this.server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => this.handle(req) });
  }

  get base() {
    return `http://127.0.0.1:${this.server.port}/api/v10`;
  }
  get cdn() {
    return `http://127.0.0.1:${this.server.port}/cdn`;
  }
  get twemoji() {
    return `http://127.0.0.1:${this.server.port}/twemoji`;
  }
  stop() {
    this.server.stop(true);
  }

  nextId(): string {
    this.seq += 1n;
    return (BigInt(snowflakeFromTime(Date.now())) + this.seq).toString();
  }

  allChannels() {
    return [...this.channels, ...this.threads, ...this.dms];
  }

  /** Add a guild member (also resolvable via GET /users/{id}). */
  addMember(user: DUser, nick: string | null = null) {
    this.users.set(user.id, user);
    this.members.set(user.id, { roles: [], nick });
  }

  post(channelId: string, author: DUser, content: string, id = this.nextId(), extra: Partial<DMessage> = {}): DMessage {
    const m: DMessage = {
      id,
      channel_id: channelId,
      author,
      content,
      timestamp: new Date().toISOString().replace("Z", "000+00:00"),
      mentions: [],
      mention_roles: [],
      attachments: [],
      type: 0,
      ...extra,
    };
    this.messages.get(channelId)!.push(m);
    const ch = this.allChannels().find((c) => c.id === channelId)!;
    ch.last_message_id = id;
    return m;
  }

  createThread(parentId: string, name: string): DChannel {
    const th: DChannel = { id: this.nextId(), type: 11, name, guild_id: GUILD_ID, parent_id: parentId };
    this.threads.push(th);
    this.messages.set(th.id, []);
    return th;
  }

  /** Attachments for an uploaded message (payload attachments [{id, filename}]) */
  private attachmentsFor(list?: { id: number; filename: string }[]) {
    return (list ?? []).map((a) => ({ id: this.nextId(), filename: a.filename, url: `${this.cdn}/attachments/${a.filename}` }));
  }

  private json(data: unknown, status = 200, headers: Record<string, string> = {}) {
    return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Fake CDN / Twemoji: no auth, serves a tiny PNG whose bytes include the path
    if (url.pathname.startsWith("/cdn/") || url.pathname.startsWith("/twemoji/")) {
      this.cdnRequests.push({ path: url.pathname + url.search, auth: req.headers.has("authorization") });
      if (url.pathname.includes("missing") || url.pathname.endsWith("/0.png")) return new Response("nope", { status: 404 });
      const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode(url.pathname)]);
      return new Response(png, { headers: { "content-type": "image/png" } });
    }
    const path = url.pathname.replace(/^\/api\/v10/, "");
    let body: any;
    if ((req.headers.get("content-type") ?? "").startsWith("multipart/form-data")) {
      const form = await req.formData();
      body = JSON.parse(String(form.get("payload_json")));
      for (const [k, v] of form.entries()) {
        const f = v as unknown;
        if (k.startsWith("files[") && f instanceof File) this.uploads.push({ name: f.name, size: f.size, type: f.type });
      }
    } else if (req.method !== "GET" && req.method !== "PUT" && req.method !== "DELETE") {
      body = await req.json().catch(() => undefined);
    }
    this.requests.push({ method: req.method, path: path + url.search, body });

    if (req.headers.get("authorization") !== `Bot ${GOOD_TOKEN}`) {
      return this.json({ message: "401: Unauthorized", code: 0 }, 401);
    }
    if (this.rateLimitNext > 0) {
      this.rateLimitNext--;
      return this.json({ message: "You are being rate limited.", retry_after: 0.05, global: false }, 429, { "retry-after": "1" });
    }

    let m: RegExpMatchArray | null;
    if (path === "/users/@me") return this.json(BOT);
    if (path === "/gateway/bot") {
      return this.gatewayUrl
        ? this.json({ url: this.gatewayUrl, shards: 1, session_start_limit: { remaining: 1000 } })
        : this.json({ message: "unavailable" }, 500);
    }
    if (path === `/guilds/${GUILD_ID}`)
      return this.json({
        id: GUILD_ID,
        name: "test-guild",
        owner_id: HUMAN.id,
        roles: [
          { id: GUILD_ID, name: "@everyone", permissions: (VIEW | HISTORY | SEND).toString() },
          { id: BOT_ROLE, name: "Agent", permissions: "0" },
        ],
      });
    if (path === `/guilds/${GUILD_ID}/members/${BOT.id}`) return this.json({ roles: [BOT_ROLE] });
    if (path === `/guilds/${GUILD_ID}/members/@me` && req.method === "PATCH") {
      this.nick = body.nick;
      return this.json({ roles: [BOT_ROLE], nick: this.nick, user: BOT });
    }
    if (path === `/guilds/${GUILD_ID}/emojis`) return this.json(this.emojis);
    if (url.pathname.endsWith(`/guilds/${GUILD_ID}/members/search`)) {
      const q = (url.searchParams.get("query") ?? "").toLowerCase();
      const limit = Number(url.searchParams.get("limit") ?? "1");
      const hits = [...this.members.entries()]
        .map(([id, mem]) => ({ ...mem, user: this.users.get(id)! }))
        .filter((m) => m.user && [m.user.username, m.nick].some((x) => x?.toLowerCase().startsWith(q)));
      return this.json(hits.slice(0, limit));
    }
    if (path === "/users/@me/channels" && req.method === "POST") {
      const uid = body.recipient_id as string;
      let dm = this.dms.find((d) => (d as any).recipient === uid);
      if (!dm) {
        dm = { id: this.nextId(), type: 1, ...({ recipient: uid } as object) } as DChannel;
        this.dms.push(dm);
        this.messages.set(dm.id, []);
      }
      return this.json(dm);
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/pins\/(\d+)$/))) {
      if (!this.messages.get(m[1]!)?.some((x) => x.id === m![2])) return this.json({ message: "Unknown Message", code: 10008 }, 404);
      if (req.method === "PUT") this.pins.add(m[2]!);
      else this.pins.delete(m[2]!);
      return new Response(null, { status: 204 });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/([^/]+)$/)) && req.method === "DELETE") {
      const emoji = decodeURIComponent(m[3]!);
      const idx = this.reactions.findIndex((r) => r.channel === m![1] && r.message === m![2] && r.emoji === emoji);
      if (idx < 0) return this.json({ message: "Unknown Emoji", code: 10014 }, 404);
      if (m[4] !== "@me") return this.json({ message: "Missing Permissions", code: 50013 }, 403);
      this.reactions.splice(idx, 1);
      return new Response(null, { status: 204 });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/threads$/)) && req.method === "POST") {
      if (this.threads.some((t) => t.id === m![2])) return this.json({ message: "A thread has already been created for this message", code: 160004 }, 400);
      const th: DChannel = { id: m[2]!, type: 11, name: body.name, guild_id: GUILD_ID, parent_id: m[1]! };
      this.threads.push(th);
      this.messages.set(th.id, []);
      return this.json(th, 201);
    }
    if ((m = path.match(/^\/channels\/(\d+)\/threads$/)) && req.method === "POST") {
      const parent = this.allChannels().find((c) => c.id === m![1]);
      if (!parent) return this.json({ message: "Unknown Channel", code: 10003 }, 404);
      const isForum = parent.type === 15 || parent.type === 16;
      const th: DChannel = { id: this.nextId(), type: isForum ? 11 : body.type, name: body.name, guild_id: GUILD_ID, parent_id: parent.id };
      this.threads.push(th);
      this.messages.set(th.id, []);
      if (isForum) {
        const starter = this.post(th.id, BOT, body.message?.content ?? "", th.id, { embeds: body.message?.embeds ?? [], attachments: this.attachmentsFor(body.message?.attachments) });
        return this.json({ ...th, message: starter }, 201);
      }
      return this.json(th, 201);
    }
    if ((m = path.match(new RegExp(`^/guilds/${GUILD_ID}/members/(\\d+)$`)))) {
      const mem = this.members.get(m[1]!);
      return mem ? this.json(mem) : this.json({ message: "Unknown Member", code: 10007 }, 404);
    }
    if ((m = path.match(/^\/users\/(\d+)$/))) {
      const u = this.users.get(m[1]!);
      return u ? this.json(u) : this.json({ message: "Unknown User", code: 10013 }, 404);
    }
    if ((m = path.match(/^\/channels\/(\d+)\/typing$/)) && req.method === "POST") {
      this.typing.push(m[1]!);
      return new Response(null, { status: 204 });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && req.method === "DELETE") {
      const list = this.messages.get(m[1]!);
      const idx = list?.findIndex((x) => x.id === m![2]) ?? -1;
      if (idx < 0) return this.json({ message: "Unknown Message", code: 10008 }, 404);
      if (list![idx]!.author.id !== BOT.id) return this.json({ message: "Missing Permissions", code: 50013 }, 403);
      list!.splice(idx, 1);
      return new Response(null, { status: 204 });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && req.method === "PATCH") {
      const msg = this.messages.get(m[1]!)?.find((x) => x.id === m![2]);
      if (!msg) return this.json({ message: "Unknown Message", code: 10008 }, 404);
      if (msg.author.id !== BOT.id) return this.json({ message: "Cannot edit a message authored by another user", code: 50005 }, 403);
      if (body.content !== undefined) msg.content = body.content;
      if (body.embeds !== undefined) msg.embeds = body.embeds;
      return this.json({ ...msg, edited_timestamp: new Date().toISOString() });
    }
    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && req.method === "GET") {
      const msg = this.messages.get(m[1]!)?.find((x) => x.id === m![2]);
      return msg ? this.json(msg) : this.json({ message: "Unknown Message", code: 10008 }, 404);
    }
    if (path === `/guilds/${GUILD_ID}/channels`) return this.json(this.channels);
    if (path === `/guilds/${GUILD_ID}/threads/active`) return this.json({ threads: this.threads, members: [] });

    if ((m = path.match(/^\/channels\/(\d+)$/))) {
      const ch = this.allChannels().find((c) => c.id === m![1]);
      return ch ? this.json(ch) : this.json({ message: "Unknown Channel", code: 10003 }, 404);
    }

    if ((m = path.match(/^\/channels\/(\d+)\/messages$/))) {
      const cid = m[1]!;
      if (this.forbiddenChannels.has(cid)) return this.json({ message: "Missing Access", code: 50001 }, 403);
      const list = this.messages.get(cid);
      if (!list) return this.json({ message: "Unknown Channel", code: 10003 }, 404);

      if (req.method === "POST") {
        const dm = this.dms.find((d) => d.id === cid) as any;
        if (dm && this.noDms.has(dm.recipient)) return this.json({ message: "Cannot send messages to this user", code: 50007 }, 403);
        const extra: Partial<DMessage> = { embeds: body.embeds ?? [], attachments: this.attachmentsFor(body.attachments) };
        if (body.message_reference) {
          extra.type = 19;
          extra.message_reference = body.message_reference;
          extra.referenced_message = list.find((x) => x.id === body.message_reference.message_id) ?? null;
        }
        return this.json(this.post(cid, BOT, body.content ?? "", this.nextId(), extra));
      }

      const limit = Number(url.searchParams.get("limit") ?? "50");
      const after = url.searchParams.get("after");
      const before = url.searchParams.get("before");
      const asc = [...list].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
      let picked: DMessage[];
      if (after) picked = asc.filter((x) => BigInt(x.id) > BigInt(after)).slice(0, limit);
      else if (before) picked = asc.filter((x) => BigInt(x.id) < BigInt(before)).slice(-limit);
      else picked = asc.slice(-limit);
      return this.json(picked.reverse()); // Discord returns newest first
    }

    if ((m = path.match(/^\/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/@me$/)) && req.method === "PUT") {
      this.reactions.push({ channel: m[1]!, message: m[2]!, emoji: decodeURIComponent(m[3]!) });
      return new Response(null, { status: 204 });
    }

    return this.json({ message: "404: Not Found", code: 0 }, 404);
  }
}

export const IDS = {
  category: OLD(1),
  times: OLD(2),
  secret: OLD(3),
  botSecret: OLD(4),
  forbidden: OLD(5),
};
