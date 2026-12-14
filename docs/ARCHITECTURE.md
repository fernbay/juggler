# Architecture

juggler is a small Effect 4 program. Pure logic (routing, limit parsing, model names) is plain
functions with no services; everything that touches the outside world (files, HTTP, child
processes, the clock) is an Effect service with a `layer`, so every behaviour is testable with
in-memory or temporary layers and `TestClock`.

## Stack

| Concern             | Choice                                                                                                                                                                       |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language            | TypeScript 7, `erasableSyntaxOnly`, imports with `.ts` extensions                                                                                                            |
| Runtime             | Node >= 22.19 (published bundle) or Bun; dev runs the sources directly (`vpx src/bin.ts`)                                                                                    |
| Effect              | `effect` 4.1 (Schema, Context, Layer, Schedule, DateTime, `effect/cli`, `effect/process`, `effect/http`, `effect/ai` McpServer), `@effect/platform-node` for the Node layers |
| Toolchain           | Vite+ (`vp`): oxlint, oxfmt, Vitest 5 with `@effect/vitest`, `vp pack` (tsdown/Rolldown)                                                                                     |
| Package manager     | pnpm 12 (pinned in `packageManager`; `vp install` provisions it)                                                                                                             |
| Standalone binaries | `bun build --compile` (Linux and macOS, x64 and arm64)                                                                                                                       |
| Config format       | TOML, parsed with `smol-toml`, decoded with Effect Schema                                                                                                                    |

Effect's own agent guide ships in `node_modules/effect/AGENTS.md` and
`node_modules/effect/ai-docs/src/**`. It is the reference for API shapes; the Effect version
installed here is authoritative over anything remembered.

## Routing

The router is a pure function of `(config, state, markers, nowMillis, request)`. It never reads
files or the clock itself.

```ts
export interface RouteRequest {
  readonly client: string | null      // a stable caller name; null = an anonymous session
  readonly model: string | null       // requested model id or alias; null = caller does not care
  readonly provider?: Provider | null // null = the provider of the model's family, else claude
}
export const verdicts: (input: RouteInput, family: string | null, provider: Provider) => ReadonlyArray<Verdict>
export const resolve: (input: RouteInput, request: RouteRequest) => Result.Result<Decision, NoRoute>
```

**Providers.** An account's `provider` is `claude`, `codex` or `agy`. `resolve` considers only the
accounts of one provider: `request.provider`, else the provider of the model's family (`gpt` ->
`codex`, `gemini` -> `agy`, every other family -> `claude`), else `claude`. A model whose family
belongs to another provider is refused (`gpt-6 does not run in Claude Code`), except on agy, which
runs models of every provider. An agy account judges a request that names no model by the `gemini`
family. `statusOf` computes shares within each provider.

`RouteInput` is `{ config, state, markers, withCredentials, now }`, with `now` in epoch milliseconds.

An account's **rate** for a model family is the weekly percent per hour it can still spend
without crossing a ceiling. It is computed per enabled account that has credentials (the caller
passes the set of accounts with credentials in `RouteInput.withCredentials`):

1. A marker for this account that is still active (`until > now`) and matches the family (or has
   `family = null`): closed, why = `limited until <time>: <reason>`. Checked first, so a marker
   closes an account even when its reading is missing or stale.
2. A `ProbeFailed` reading with reason `signed_out`: closed, why = `sign-in expired; run /login`.
   Reason `no_credentials` (a login that exists but is malformed, unreadable or a Keychain error):
   closed, why = `login unreadable`. Reason `unavailable` (the provider's command could not
   start): closed, why = its detail, `could not start <command>`. Both reopen with the next successful probe: after `/login`, the
   daemon's next tick, or at once with `juggler status --refresh`.
3. No reading, another `ProbeFailed` reading (`network`, `http_error`, `bad_response`, or an
   `unauthorized` token that a session can still refresh), or a reading older than `staleAfter`
   seconds: **unknown**.
   An unknown account gets the average rate of the known open accounts (1.0 if none are known).
   Except: a stale reading (or, under a `ProbeFailed`, the account's `state.lastUsage` reading) that
   has the 5-hour, weekly or requested family window at or above its ceiling (rules 5 to 7) with a
   non-null `resetsAt` still in the future: closed, why = `<window> at <pct> until <reset> (last
   reading <age> ago)`. Usage only rises until a reset. A stale `locked`, or a full window without a
   reset, stays unknown.
4. `locked`: closed.
5. 5-hour `session.pct >= ceilings.session`, or the family's own 5-hour window
   `usage.sessions[family]` (agy) at that ceiling, while its reset is in the future: closed.
6. Weekly: `weekly.pct >= ceilings.weekly`: closed; else `rate = (ceilings.weekly - weekly.pct) / hoursToReset(weekly)`.
   Without a weekly window `rate = 1`.
7. Model family with a window in `usage.models[family]`: the ceiling is `models[family].maxPct`
   if set, else `ceilings.model`. At or above it: closed; else `rate = min(rate, (ceiling - pct) / hoursToReset)`.
8. Either 5-hour window at `ceilings.slowSession` or above: `rate *= 0.5`.
9. `weight = rate * account.weight`.

`hoursToReset(w)` is `max((w.resetsAt ?? now + 1h) - now, 15 min)` in hours.

**Choosing** among accounts with weight > 0:

- A pin (`config.pins[client]`) wins while the pinned account is open.
- `strategy = "ordered"`: the first open account in config order.
- `strategy = "balance"` with a client: a stable placement. Hash the client name (FNV-1a 32-bit
  with the murmur3 fmix32 finaliser) to `u` in [0, total weight) and walk the accounts in config
  order. The same client keeps landing on the same account while weights are steady.
- `strategy = "balance"` without a client: the account with the highest weight (ties: config order).

**Models.** `familyOf(model)` lower-cases, drops a leading `claude`, and takes the first run of
letters (`claude-opus-5-5` -> `opus`, `Haiku` -> `haiku`, `claude-3-5-sonnet-x` -> `sonnet`), then maps
the Claude Code aliases `best`, `opusplan` and `default` to `opus`. A requested model whose family is
none of `opus`, `sonnet`, `haiku`, `fable`, `gpt`, `gemini` or a `config.models` key, or that has no
family, is refused like a denied one, so no deny rule or model ceiling is ever skipped. If the family
is refused, or no account is open for it, and `fallbackModel` is set (its family differs and its
provider is the request's), the router resolves the fallback instead and sets `fellBack`. Otherwise it returns `NoRoute` with
every account's verdict, so the caller can say exactly why.

## Usage readings

### Claude

`GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer <token>`,
`anthropic-beta: oauth-2025-04-20` and `User-Agent: juggler/<version>`. juggler never presents
itself as Claude Code. Timeout 20 s. The URL can be overridden with `JUGGLER_USAGE_URL` for tests, and
only an `https:` URL or a loopback `http:` URL is accepted, so a token is never sent in clear text
to another host.

Response, as observed (undocumented; parse defensively with Schema, unknown fields ignored):

- `limits[]`: `{ kind, percent, resets_at, scope: { model: { display_name } } | null }`, where `kind` is
  `session` (5-hour), `weekly_all`, or `weekly_scoped` (per model; family = `familyOf(display_name)`).
- Older shape, used only when `limits` lacks the slot: `five_hour` and `seven_day` objects with
  `utilization` and `resets_at`, and `seven_day_opus` / `seven_day_sonnet` as model windows.
  Any of these objects with a non-null `locked_reason` sets `locked`.

### Codex

`<commands.codex> app-server`, with `CODEX_HOME` set to the account's directory (removed for the
default account), speaks JSON-RPC over stdio. juggler writes `initialize`, `initialized` and
`account/rateLimits/read` at once and keeps stdin open: the server drops requests still queued
when stdin closes. The first reply with id 2 is the reading; the process is stopped once it
arrives, or after 30 s (`network`). The read asks the backend for the plan's windows and starts no
turn, so it spends no quota.

- `rateLimits.primary` and `secondary`: `{ usedPercent, windowDurationMins, resetsAt }` with
  `resetsAt` in epoch seconds. A window of one day or less is the 5-hour window, a longer one the
  weekly window; without a duration, primary is 5-hour and secondary weekly.
- `rateLimitsByLimitId` meters single models whose ids share the `gpt` family; it is not read.
- `ordinaryUsageAllowed = false` while every window is under 100% sets `locked`.
- An error reply that mentions authentication is `signed_out`; any other error is `http_error`
  (detail `codex error <code>`).

### Antigravity

`<commands.agy> usage --json`, with `HOME` set to the account's directory (inherited for the
default account), timeout 30 s. `command.data.groups[]` holds `{ name, description, buckets[] }`, each bucket
`{ window: "weekly" | "5h", remaining_fraction, reset_time }`. A group's families are the known
families of the models its description lists (`Models within this group: Gemini 4 Neon, ...`) and
of its name. Its weekly bucket goes to `usage.models[family]` and its 5-hour bucket to
`usage.sessions[family]`, with `pct = (1 - remaining_fraction) * 100`; a missing fraction counts as
0, the protobuf default it would be omitted for, and a family in two groups keeps the fuller window.
`session` and `weekly` stay null. When nobody is signed in agy prints a sentence about signing in on
stderr and exits with 1: `signed_out`. A child of either probe that ignores SIGTERM is killed 2 s
later.

### Failures

A provider command that cannot start is `unavailable`, detail `could not start <command>`, and
closes the account like a dead login. For Claude, failures map to `ProbeFailed` as follows: credentials that cannot be read `no_credentials`; a sign-in
(refresh token) that has expired while the access token has too `signed_out`, without a request;
HTTP 401/403 `unauthorized` when the access token has expired and its sign-in has not (a session
refreshes it), otherwise `signed_out`; other HTTP `http_error` (detail `http <status>`), transport
`network`, undecodable body `bad_response`.

## Credentials

An account has a login when its login file is a non-empty file: `.credentials.json` in a Claude
config directory, `auth.json` in a Codex home, `.gemini/antigravity-cli/antigravity-oauth-token`
in an agy home. juggler reads only Claude logins; Codex and agy read their own when juggler runs
them.

`<account home>/.credentials.json` -> `claudeAiOauth.{accessToken, expiresAt, refreshTokenExpiresAt,
subscriptionType}` (expiries are epoch milliseconds). The token is wrapped in `Redacted` at once
and only unwrapped to build the Authorization header. On macOS, when the file is absent or empty,
the same JSON is read from the Keychain with
`security find-generic-password -a <user> -s <service> -w`, where `<user>` is `$USER` (else the
login name; `claude-code-user` when it has characters outside `[A-Za-z0-9._-]`) and `<service>` is
`Claude Code-credentials` for the default account, or `Claude Code-credentials-<h>` for a custom
directory, `<h>` being the first 8 hex digits of the SHA-256 of `account.dir` in NFC form. That is the
`CLAUDE_CONFIG_DIR` juggler exports, unchanged, which is what Claude Code hashes.

## State

All under `Paths.stateDir` (directory 0700, files 0600), times as ISO 8601 UTC strings:

| File                                      | Content                                                                                                                                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `state.json`                              | `StateFile`: last reading per account, keepalive attempts, alert de-dup times, and `lastUsage`, the last good reading of an account whose current reading is a failure |
| `samples.jsonl`                           | every reading `{ account, reading }`, rotated to `samples.jsonl.1` at 5 MiB                                                                                            |
| `events.jsonl`                            | `JugglerEvent`s, rotated at 1 MiB                                                                                                                                      |
| `sessions.jsonl`                          | `SessionRecord` per `juggler run`, rotated at 1 MiB                                                                                                                    |
| `markers/<account>.<family or _all>.json` | active `Marker`s                                                                                                                                                       |
| `state.lock`, `daemon.lock`               | `update` lock and the single-daemon lock                                                                                                                               |

Writes go to a temporary file and are renamed into place; a config file that is a symbolic link
is written where the link points. `update` takes an exclusive lock on `state.lock` (created with
`O_EXCL`, retried with a short schedule) so concurrent CLI commands and the daemon never drop each
other's changes. A lock whose time is more than 30 s from now, either way, was left by a process
that died holding it. Only one process at a time may break such a lock: it first creates
`<lock>.break` with `O_EXCL` (abandoned after 5 s), checks the lock again and moves it aside.
Commands that change the config (`init`, `account add`, `account remove`) hold the same kind of
lock on `<config>.lock` across load, change and save. Decisions that must happen once, such as
starting a keepalive session or clearing a marker early, are claimed inside `update`, so a daemon
tick and a scheduled `juggler tick` never both act on the same earlier reading. Markers are written
and cleared under `state.lock` too: clearing re-reads the marker file and removes it only while it
still holds the marker that was judged (same `setAt`, `until`, `statedReset` and `reason`), so a
marker that `juggler limited` wrote during a tick survives, and only the tick that removed a marker
reports it.

`daemon.lock` records the holder's pid, the boot (the kernel's boot id on Linux, the boot time
elsewhere) and, on Linux, the process start time from `/proc/<pid>/stat`. A lock is taken over when
its pid is dead, is this process's own pid without being held by it, was recorded in another boot,
or now belongs to a process that started later, so a pid reused after a crash or a reboot never
blocks a new daemon on Linux. Breaking a dead owner's lock goes through `daemon.lock.break` as
above. macOS has no start time to compare: if a daemon is killed and an unrelated process later gets
its pid in the same boot, a new daemon reports that one is running until that process exits. Remove
`daemon.lock` from the state directory once no juggler daemon is running.

## Daemon

`tick` for every enabled account with credentials:

1. **Probe**, append the sample, and keep the previous good reading while transient failures
   are younger than `staleAfter` (the first failure after a success logs one event). A
   `signed_out` or `no_credentials` failure replaces it at once, so routing closes the account. The failure that replaces
   it moves the good reading to `lastUsage`; the next good reading removes it from there.
2. **Keepalive** (when enabled, Claude accounts only), after the probe so that a 401 from this tick counts: if the access token expires within 10 minutes, or the last
   reading was `unauthorized`, and no attempt was made in the last 10 minutes, spawn
   `<claude> -p --model <keepalive.model> "Reply OK."` with the account's environment, in
   `<stateDir>/keepalive` (created 0700 before each start, never removed, so a session started by
   a one-shot `tick` keeps its working directory), output discarded, detached. Record the attempt. On a later tick, an
   expiry that moved forward by over 10 minutes logs `token refreshed`; still under 15 minutes
   left after 5 minutes logs a warning. A refresh token with under 5 days left raises an alert
   once a day: the user must run `/login` for that account.
3. **Markers**, read again after this account's probe. A marker without a stated reset clears once a reading taken at least 10 minutes
   after the marker shows the account open for that family. A marker with a stated reset holds
   until then, except once per stated reset: when the stated reset is more than 6 hours after
   the marker was set and a reading at least 30 minutes after the marker shows weekly (and the
   family window) under 90%, it clears early with an event.
4. **Alerts.** A weekly or model window at or above `alerts.nearFullPct` alerts once per 12 hours
   per account and window.

The loop takes `daemon.lock` (exclusive, non-blocking: `DaemonRunning` when held, see State), logs a start
event, and repeats `tick` on `Schedule.spaced(interval)`, logging and surviving a failed tick.

## Launcher

`juggler run [--client <name>] [--model <model>] [--provider <provider>] [--wait] [-- command...]`
(default command `commands.<provider>`, followed by `--model <model>` for codex and agy when a model
was resolved):

- a command whose file name is that of one of `[commands]` sets the provider when `--provider` is
  absent, and is refused when `--provider` names another one, because the CLI would otherwise run
  on its own default login;
- the model is `--model`; for a Claude request without one, a non-empty `ANTHROPIC_MODEL` from the
  environment (with a notice on stderr; `pick` does the same), else none. A `--model` inside the
  command is not seen by routing, so `run` prints a notice when the command has one;
- resolve; on `NoRoute` exit 3 with the reason, or with `--wait` re-read state every 60 s until
  an account opens;
- environment: `JUGGLER_ACCOUNT=<name>`; `HOME` set to the real home directory, or for agy to the
  account's directory; `JUGGLER_HOME` set to the real home for agy, which juggler reads before
  `HOME`, so a juggler started inside an agy session finds its own config and state; the account's
  directory in `CLAUDE_CONFIG_DIR` or `CODEX_HOME` (removed for the default account); for Claude,
  `ANTHROPIC_MODEL` when a model was resolved. `pick --env` and `--shell` print the same without
  `HOME`, and refuse an agy decision. `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_UNIX_SOCKET`, `CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR`,
  `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` and `CLAUDE_SECURESTORAGE_CONFIG_DIR` are removed with a
  one-line notice on stderr from a Claude session, because Claude Code prefers them over the
  account's login (keepalive sessions and the alert command get the same removal);
- for a Claude session, a provider switch (`CLAUDE_CODE_USE_BEDROCK`, `_FOUNDRY`, `_GATEWAY` or `_VERTEX` set to 1, true,
  yes or on) sends the session to a provider no subscription covers, so `run` refuses to start;
- inherit stdio (interactive sessions work), forward the exit code (128 + the signal number for a
  child killed by a signal), record a `SessionRecord`;
- after a non-zero exit, probe that account once so the next pick sees a fresh reading.

## CLI

Every command takes `--json` where it prints data: a stable envelope
`{ "juggler": 1, "data": ... }`. stdout is data, stderr is progress and notices. Times in `--json`
output, MCP results and state files are ISO 8601 UTC strings (`2026-11-28T18:08:20.195Z`).

| Command                                                           | Purpose                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `init [--force]`                                                  | write a config, detecting the directories that hold a login: `~/.claude`, `~/.claude-*`, `~/.claude-accounts/*`, `~/.codex`, `~/.codex-*`, `~` (agy) and `~/.agy-*`                                                                                                                                                                                                               |
| `account add <name> [--provider] [--dir] [--share <files>]`       | create the account's directory (`~/.claude-<name>`, `~/.codex-<name>` or `~/.agy-<name>`), for Claude link shared files from `~/.claude` (CLAUDE.md, settings.json, agents, commands, skills, plugins by default; missing directories and settings.json are created there first; dot files are refused), add it, print the login step; `--dir default` adds the `~/.claude` login |
| `account list`, `account remove <name>`                           |                                                                                                                                                                                                                                                                                                                                                                                   |
| `status [--refresh] [--json]`                                     | every account's windows, open/closed and why, share, token and sign-in time left, daemon age, last 24 h of sessions                                                                                                                                                                                                                                                               |
| `pick [--client] [--model] [--provider] [--json\|--env\|--shell]` | the routing decision; exit 3 when nothing is open                                                                                                                                                                                                                                                                                                                                 |
| `run [--client] [--model] [--provider] [--wait] -- <cmd>`         | launch as the picked account                                                                                                                                                                                                                                                                                                                                                      |
| `limited <account> [--model] [--for <dur>] [--message <text>]`    | set a marker (a stated reset in the message is honoured)                                                                                                                                                                                                                                                                                                                          |
| `classify <log> [--seconds n]`                                    | print `limit <line>`, `config <line>` or `none` for a finished session log                                                                                                                                                                                                                                                                                                        |
| `daemon`, `tick`                                                  | the loop / one pass                                                                                                                                                                                                                                                                                                                                                               |
| `events [--limit\|-n <n>]`                                        | recent events                                                                                                                                                                                                                                                                                                                                                                     |
| `doctor`                                                          | check config, every account's login, token and one probe of the endpoint, the daemon, Claude Code                                                                                                                                                                                                                                                                                 |
| `statusline`                                                      | one line for Claude Code's `statusLine`                                                                                                                                                                                                                                                                                                                                           |
| `mcp`                                                             | stdio MCP server                                                                                                                                                                                                                                                                                                                                                                  |
| `service install\|uninstall\|status`                              | run the daemon under systemd --user (Linux) or launchd (macOS); install (re)starts it, refuses a package-runner cache path and notes a version-manager Node                                                                                                                                                                                                                       |
| `skill install [--dir]`                                           | install the Claude Code skill                                                                                                                                                                                                                                                                                                                                                     |

## MCP

`effect/ai` `McpServer.layerStdio` with a Toolkit of read-only tools: `juggler_status` (accounts,
windows, verdicts for a session that names no model, active markers, daemon age; a family marker is
also named in the account's reason), `juggler_pick` (`{ client?, model?, provider? }` -> Decision), `juggler_events`
(`{ limit? }`). No tool changes configuration or starts processes.

## Statusline

Shows Claude accounts only. Reads Claude Code's status JSON from stdin (it carries the current session's own
`rate_limits.five_hour` / `seven_day` percentages), the config and `state.json`; prints one line
such as `juggler work* 72% wk 12% 5h  personal 37% wk` where `*` marks the account of the current
session (matched by `CLAUDE_CONFIG_DIR`), which also shows its 5-hour window (from stdin, else the
stored reading until that window resets). No network. Must finish fast: no Effect runtime work beyond
reading two small files.

## Conventions

- Effect style per `node_modules/effect/AGENTS.md`: `Context.Service` classes with a static
  `layer`, `Effect.fn("Name.method")` for service methods, `Schema` for every external input,
  `Schema.TaggedError` errors, `DateTime`/`Clock` for time (never `Date.now()`), no `console`.
- Errors are values; the CLI maps each tagged error to one plain sentence and an exit code
  (1 error, 2 usage, 3 no route).
- No personal data in output, logs or events: no email, account UUID, organisation id or token.
  Account names are the user's own labels.
- Pure modules get exhaustive table tests; services are tested through their layers with
  temporary directories and stubbed HTTP; time-based behaviour uses `TestClock`.
