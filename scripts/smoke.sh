#!/usr/bin/env bash
# End-to-end smoke test of a built juggler against a loopback usage stub, in a throwaway HOME.
# Usage: scripts/smoke.sh <command...>, for example scripts/smoke.sh dist/bin/juggler
set -euo pipefail

if [[ $# -eq 0 ]]; then
  echo "usage: scripts/smoke.sh <juggler command...>" >&2
  exit 2
fi
juggler=("$@")

sandbox="$(mktemp -d)"
stub_pid=""
cleanup() {
  if [[ -n "$stub_pid" ]]; then kill "$stub_pid" 2>/dev/null || true; fi
  rm -rf "$sandbox"
}
trap cleanup EXIT

fail() {
  echo "smoke: $*" >&2
  exit 1
}

# holds <text> <js expression over data> exits 0 when the expression is true for the envelope's data.
holds() {
  node -e 'const data = JSON.parse(process.argv[1]).data; process.exit(eval(process.argv[2]) ? 0 : 1)' "$1" "$2"
}

now_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
for dir in .claude .claude-work; do
  mkdir -p "$sandbox/home/$dir"
  printf '{"claudeAiOauth":{"accessToken":"smoke-token","expiresAt":%s,"refreshTokenExpiresAt":%s,"subscriptionType":"max"}}\n' \
    "$((now_ms + 5 * 3600000))" "$((now_ms + 20 * 86400000))" >"$sandbox/home/$dir/.credentials.json"
done

# /usage answers like the real endpoint, /redirect sends a 302 to /elsewhere, which must never be reached.
cat >"$sandbox/stub.mjs" <<'EOF'
import { createServer } from "node:http"
import { writeFileSync } from "node:fs"
const [portFile, hitsFile] = process.argv.slice(2)
const resets = new Date(Date.now() + 2 * 86400000).toISOString()
const body = JSON.stringify({
  limits: [
    { kind: "session", percent: 41, resets_at: resets, scope: null },
    { kind: "weekly_all", percent: 63.5, resets_at: resets, scope: null },
  ],
})
const server = createServer((request, response) => {
  if (request.url === "/usage") {
    response.writeHead(200, { "content-type": "application/json" })
    return response.end(body)
  }
  if (request.url === "/redirect") {
    response.writeHead(302, { location: `http://127.0.0.1:${server.address().port}/elsewhere` })
    return response.end()
  }
  writeFileSync(hitsFile, `${request.url} ${request.headers.authorization ?? "-"}\n`, { flag: "a" })
  response.writeHead(200, { "content-type": "application/json" })
  response.end(body)
})
server.listen(0, "127.0.0.1", () => writeFileSync(portFile, String(server.address().port)))
EOF
node "$sandbox/stub.mjs" "$sandbox/port" "$sandbox/hits" &
stub_pid=$!
for _ in $(seq 100); do
  [[ -s "$sandbox/port" ]] && break
  sleep 0.05
done
[[ -s "$sandbox/port" ]] || fail "the usage stub did not start"
base="http://127.0.0.1:$(cat "$sandbox/port")"

run() {
  env -i \
    HOME="$sandbox/home" \
    PATH="$PATH" \
    TZ=UTC \
    JUGGLER_CONFIG="$sandbox/config/config.toml" \
    JUGGLER_STATE_DIR="$sandbox/state" \
    JUGGLER_USAGE_URL="${usage_url:-$base/usage}" \
    "${juggler[@]}" "$@"
}

run --help >/dev/null || fail "--help failed"

init="$(run init --json)" || fail "init failed"
holds "$init" 'data.accounts.some((a) => a.name === "work")' || fail "init did not find ~/.claude-work: $init"

status="$(run status --refresh --json)" || fail "status --refresh failed"
holds "$status" 'data.accounts.some((a) => a.weekly?.pct === 63.5)' || fail "status did not show the stubbed weekly window: $status"

line="$(echo '{}' | run statusline)" || fail "statusline failed"
[[ "$line" == juggler* ]] || fail "unexpected statusline: $line"

initialize='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}'
reply="$(printf '%s\n' "$initialize" | run mcp)" || fail "mcp failed"
grep -q '"serverInfo"' <<<"$reply" || fail "mcp did not answer initialize: $reply"

# doctor exits 1 here, because every probe fails.
redirected="$(usage_url="$base/redirect" run doctor --json || true)"
holds "$redirected" 'data.checks.some((c) => c.detail.includes("probe failed: http_error"))' ||
  fail "a redirect was not reported as an http error: $redirected"
[[ ! -e "$sandbox/hits" ]] || fail "the probe followed a redirect: $(cat "$sandbox/hits")"

echo "smoke: ok"
