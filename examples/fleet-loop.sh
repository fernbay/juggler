#!/usr/bin/env bash
# Run headless Claude Code sessions one after another, each on the account juggler picks.
#
#   examples/fleet-loop.sh <client> <prompt-file> [model]
#
# Start several copies with different client names to run sessions side by side; juggler spreads
# the clients over your accounts by their shares. Logs go to $FLEET_LOGS (default ./fleet-logs).
# Stop with Ctrl-C.
#
# After each session, `juggler classify` says whether the log ended on a usage limit. If it did,
# `juggler limited` marks that account, honouring a reset time stated in the message, so the next
# pick goes elsewhere. A configuration error (an unknown model, say) stops the loop, because
# retrying cannot fix it.
set -euo pipefail

usage="usage: fleet-loop.sh <client> <prompt-file> [model]"
client=${1:?$usage}
prompt_file=${2:?$usage}
model=${3:-}
logs=${FLEET_LOGS:-./fleet-logs}
mkdir -p "$logs"

# Only the child sees JUGGLER_ACCOUNT and ANTHROPIC_MODEL, so it writes them down for the loop.
child='printf "%s %s\n" "$JUGGLER_ACCOUNT" "${ANTHROPIC_MODEL:-}" >"$1"; exec claude -p "$(cat "$2")"'

run_session() { # <log> <account file>
  if [ -n "$model" ]; then
    juggler run --client "$client" --model "$model" --wait -- sh -c "$child" sh "$2" "$prompt_file" >"$1" 2>&1
  else
    juggler run --client "$client" --wait -- sh -c "$child" sh "$2" "$prompt_file" >"$1" 2>&1
  fi
}

n=0
while true; do
  n=$((n + 1))
  base="$logs/$client-$(date +%Y%m%dT%H%M%S)-$n"
  start=$SECONDS
  status=0
  run_session "$base.log" "$base.account" || status=$?
  seconds=$((SECONDS - start))

  if [ ! -s "$base.account" ]; then
    echo "juggler could not start a session (exit $status), see $base.log" >&2
    sleep 60
    continue
  fi
  read -r account used_model <"$base.account"

  verdict=$(juggler classify "$base.log" --seconds "$seconds")
  case $verdict in
    "limit "*)
      echo "$account is limited: ${verdict#limit }" >&2
      if [ -n "$used_model" ]; then
        juggler limited "$account" --model "$used_model" --message "${verdict#limit }"
      else
        juggler limited "$account" --message "${verdict#limit }"
      fi
      ;;
    "config "*)
      echo "configuration error, stopping: ${verdict#config }" >&2
      exit 1
      ;;
    *)
      echo "session on $account ended with exit $status after ${seconds}s" >&2
      # A failure that is not a limit is often a network problem; give it a minute.
      [ "$status" -eq 0 ] || sleep 60
      ;;
  esac
done
