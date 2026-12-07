#!/usr/bin/env bash
# Poll Discord once: peek new messages, hand them to HANDLER, ack only if HANDLER succeeds.
# Cron example: */5 * * * * DISCORD_BOT_TOKEN=... /path/to/check.sh >> ~/.muse/check.log 2>&1
set -euo pipefail

MUSE="${MUSE:-muse-discord}"                 # or: "bun /path/to/dist/muse-discord.js"
DB="${MUSE_DISCORD_DB_PATH:-$HOME/.muse/state.sqlite}"
CHANNELS="${MUSE_DISCORD_CHANNEL_IDS:?set MUSE_DISCORD_CHANNEL_IDS (comma-separated)}"
HANDLER="${HANDLER:?set HANDLER (receives the check JSON on stdin)}"

out="$(mktemp)"
trap 'rm -f "$out"' EXIT

set +e
$MUSE --db "$DB" check --channel "$CHANNELS" --threads --peek --exit-nonzero-on-empty >"$out"
code=$?
set -e

case $code in
  0) ;;                                        # new messages
  3) exit 0 ;;                                 # nothing new
  *) echo "check failed ($code): $(cat "$out")" >&2; exit "$code" ;;
esac

# Ack only after the handler succeeds, so a failed run is retried next time
$HANDLER <"$out"
$MUSE --db "$DB" ack --from "$out" >/dev/null
