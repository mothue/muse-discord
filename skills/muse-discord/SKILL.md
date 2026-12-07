---
name: muse-discord
description: Check a Discord server for new messages and act on them through the muse-discord one-shot CLI (check / ack / send). Use when asked to look at Discord, see what's new in a channel or thread, reply, post, or upload files or embeds to Discord, DM a server member, react, pin, edit, open a thread or forum post, or set up a cron / check.sh job that polls Discord.
allowed-tools:
  - Bash(muse-discord *)
  - Bash(bun *)
  - Read
---

# muse-discord: one-shot Discord CLI

Every call runs once, prints one JSON document to stdout and exits. Logs go to stderr.
Read state is a per-channel watermark (last seen message id) in SQLite.

## Finding the CLI

Use the first that works:

1. `muse-discord` on PATH (after `bun run build && bun link` in the repo).
2. `bun "${CLAUDE_PLUGIN_ROOT}/dist/muse-discord.js"` (bundled, no dependencies) or `bun "${CLAUDE_PLUGIN_ROOT}/src/server.ts"` when installed as a plugin.
3. `bun run --cwd <repo> start` from a checkout.

Below, `muse-discord` stands for whichever one you found. `DISCORD_BOT_TOKEN` must be set. When running outside the repo, always pass the same `--db <path>` (or set `MUSE_DISCORD_DB_PATH`) so watermarks persist between runs.

## Reading: peek, act, then ack

Prefer this order so a crash never loses messages:

```sh
muse-discord --db ~/.muse/state.sqlite check --channel 123 --peek > /tmp/new.json
# ...read /tmp/new.json, reply or react...
muse-discord --db ~/.muse/state.sqlite ack --from /tmp/new.json
```

- `check` without `--peek` advances the watermark to what it printed. Use it only when losing a message on failure is acceptable.
- Channels: `--channel A,B` (or repeat the flag); add `--threads` to include active threads under them. Without `--channel`: `MUSE_DISCORD_CHANNEL_IDS`, else every readable channel of `--guild` (default guild).
- First run on a channel only records its latest message (`initialized_channels`); it does not return backlog.
- The bot's own messages are skipped (`--include-own` to keep them).
- `--limit N` caps messages per channel. When `truncated` is true, run again after acking to get the rest.

Output: `{status: "new"|"empty", new_count, acked, channels: [{channel_id, channel_name, channel_type, guild_id, parent_id, new_count, truncated, previous_watermark, ack_to, messages: [{id, author: {id, name, is_bot}, content, content_readable?, attachments, timestamp, thread_id, reply_to_message_id, mentions_bot, reactions}]}], initialized_channels, skipped_channels}`.

Prefer `content_readable` when present: mentions, channels, emoji and timestamps are resolved to text.

### Exit codes

| code | meaning |
|---|---|
| 0 | success (new messages, or empty without the flag) |
| 3 | nothing new, only with `--exit-nonzero-on-empty` |
| 1 | error; stdout is `{"error": {"code", "message", "status"?}}` |

### Ack

- `ack --from <file|->`: each channel to its `ack_to` from a `check --peek` output.
- `ack --channel 123 --up-to <message id>`: one channel to a given message.
- `ack --channel 123 --latest`: skip everything up to now.

Watermarks never move backwards, so repeating an ack is safe.

## Writing

```sh
muse-discord send --channel 123 --text "hello"
muse-discord send --channel 123 --reply-to 456 --text "answer"   # reply, author not pinged
muse-discord send --thread-id 789 --text "in the thread"
printf '%s' "$long_text" | muse-discord send --channel 123 --text -
```

Prints `{message_id, channel_id}` (plus `message_ids` if the text was over 2000 characters and was split). `@everyone`, `@here` and role pings are always disabled. `--mention-users id1,id2` limits pings to those users and `--mention-author` pings the replied-to user.

Files and embeds: `--file path` (repeatable; must be inside the working dir or `MUSE_DISCORD_UPLOAD_DIRS`), `--embed '{"title":"t","description":"d","color":"#5865F2"}'` (JSON object or array). Use `"image":{"url":"attachment://<file name>"}` to show an uploaded image inside the embed. A message may be files or embeds only.

### Direct messages

`muse-discord send --user <user id | name> --text "..."` sends a DM to one member of the guild. With a name, an ambiguous match is an error that lists the candidate ids: pick one and retry with the id. Don't guess. `find_members --query <prefix>` searches members. The output's `channel_id` is the DM channel, and `check --channel <it>` reads the replies.

DM only when the user asked you to, or when the task clearly calls for it. Don't DM people unprompted.

### Other tools

Run `muse-discord help` for the full list. Tool flags use the tool's parameter names (`--channel-id`, `--message-id`, …):

- `edit_message` (own messages, content ≤ 2000 / embeds), `delete_message`
- `add_reaction` / `remove_reaction` (`--emoji` is Unicode, `name:id` or `<:name:id>`), `list_emojis` (custom emoji with ready-to-use `usage` / `reaction` strings)
- `create_thread --channel-id --name [--message-id] [--content] [--private]`: in a forum/media channel this creates a post and needs `--content` or `--files`. Creating a thread on a message that already has one returns the existing thread (`already_existed: true`)
- `pin_message` / `unpin_message`, `set_nickname --nick` (`""` resets)
- `get_messages --channel-id [--before|--after]` (history, doesn't touch watermarks), `fetch_attachment` (downloads and prints local paths), `list_channels`

The bot can't show as online or set a status: that needs a live Gateway connection.

## Cron

`scripts/check.sh` in this skill is a ready-made peek → handle → ack loop. Copy it, set `HANDLER` to your command (it receives the check JSON on stdin) and schedule it.

## Don'ts

- Don't run `check` without `--peek` and then do work that might fail.
- Don't treat exit 3 as an error. Treat only exit 1 as an error.
- Don't put the bot token on the command line. Pass it through the environment, or with `bun --env-file=<file>`.
