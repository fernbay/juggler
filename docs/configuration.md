# Configuration

juggler reads one TOML file. `juggler init` writes a commented starting point; after that you can
edit it by hand, and commands that change it (`account add`, `account remove`) rewrite it in the
same layout.

## Where things live

| Path        | Default                                                                      | Override            |
| ----------- | ---------------------------------------------------------------------------- | ------------------- |
| Config file | `$XDG_CONFIG_HOME/juggler/config.toml`, else `~/.config/juggler/config.toml` | `JUGGLER_CONFIG`    |
| State       | `$XDG_STATE_HOME/juggler`, else `~/.local/state/juggler`                     | `JUGGLER_STATE_DIR` |

`HOME` must be set; `JUGGLER_HOME`, when set, is used in its place. juggler sets it for sessions on
agy accounts, which run with `HOME` pointing at the account. Relative `XDG_*` values are ignored, as the XDG specification requires. The
state directory is created on start with mode `0700`.

## Rules

- Every key is optional except `name` and `dir` on an account. A missing key takes the default
  listed below.
- Unknown keys are errors, so a typo never silently falls back to a default. Errors name the key,
  for example `routing.stratgy: unknown key`. Accounts are counted from zero: `accounts[0]` is the
  first `[[accounts]]` table.
- Percentages are numbers from 0 to 100 and may have a fraction (`97.5`). Durations are whole
  seconds.
- All problems in a file are reported together.

## `[routing]`

| Key              | Type                       | Default     | Meaning                                                                                                                                                            |
| ---------------- | -------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `strategy`       | `"balance"` or `"ordered"` | `"balance"` | `balance` spreads sessions by how much each account can still spend before its weekly reset. `ordered` uses the first open account in the order of `[[accounts]]`. |
| `fallback_model` | string                     | none        | Model to use instead when the requested model's family is denied or no account is open for it. Ignored when it is the same family as the request.                  |

### `[routing.pins]`

`<client> = "<account>"`. A session started with `--client <client>` uses that account whenever it
is open, and is routed normally while it is closed. The account must exist. Client names that are
not plain words are quoted: `"nightly build" = "spare"`.

## `[limits]`

Ceilings for every account. An account at or above a ceiling takes no new sessions for what the
ceiling covers.

| Key                | Default | Applies to                                                                                    |
| ------------------ | ------- | --------------------------------------------------------------------------------------------- |
| `max_session_pct`  | `95`    | The 5-hour window, while its reset is still ahead.                                            |
| `max_weekly_pct`   | `100`   | The weekly window across all models. Set it below 100 to keep some of an account's week free. |
| `max_model_pct`    | `95`    | A model's own weekly window, when the account reports one.                                    |
| `slow_session_pct` | `80`    | Not a ceiling: at or above this share of the 5-hour window, the account takes half its share. |

## `[models.<family>]`

Rules for one model family. The table name is the family, not a full model id: `opus` covers
`claude-opus-5-5`, `opus` and `Claude Opus 4`, and the aliases `best`, `opusplan` and `default`;
`gpt` covers `gpt-6.3-astra`; `gemini` covers `gemini-4-neon-high`.
juggler names the family to use if you write something else. A table for a family juggler does not
know, even an empty one, lets requests for it be routed; see
[routing.md](routing.md#families-juggler-does-not-know).

| Key       | Type    | Default         | Meaning                                                                                |
| --------- | ------- | --------------- | -------------------------------------------------------------------------------------- |
| `max_pct` | percent | `max_model_pct` | Ceiling for this family's weekly window.                                               |
| `deny`    | boolean | `false`         | Never route this family. With `fallback_model` set, requests for it fall back to that. |

## `[[accounts]]`

One table per subscription, in the order `strategy = "ordered"` uses.

| Key                | Type    | Default         | Meaning                                                                                                             |
| ------------------ | ------- | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `name`             | string  | required        | Your label: letters, digits, `-` and `_`, starting with a letter or digit, at most 32 characters. Unique.           |
| `provider`         | string  | `"claude"`      | `"claude"` (Claude Code), `"codex"` (Codex with a ChatGPT plan) or `"agy"` (Antigravity).                           |
| `dir`              | string  | required        | `"default"` for the CLI's own login, or the absolute path of the account's directory (see below). `~/` is expanded. |
| `weight`           | number  | `1`             | Multiplies the account's share under `balance`. Must be above 0; use `enabled = false` to take an account out.      |
| `enabled`          | boolean | `true`          | A disabled account is never picked or probed.                                                                       |
| `max_session_pct`  | percent | from `[limits]` | Per-account override.                                                                                               |
| `max_weekly_pct`   | percent | from `[limits]` | Per-account override.                                                                                               |
| `max_model_pct`    | percent | from `[limits]` | Per-account override.                                                                                               |
| `slow_session_pct` | percent | from `[limits]` | Per-account override.                                                                                               |

What `dir` names depends on the provider:

| Provider | `dir` is                         | `"default"` means | juggler sets        | Login file in `dir`                               |
| -------- | -------------------------------- | ----------------- | ------------------- | ------------------------------------------------- |
| `claude` | a Claude Code config directory   | `~/.claude`       | `CLAUDE_CONFIG_DIR` | `.credentials.json` (or the macOS Keychain)       |
| `codex`  | a Codex home                     | `~/.codex`        | `CODEX_HOME`        | `auth.json`                                       |
| `agy`    | the home directory agy runs with | your own `HOME`   | `HOME`              | `.gemini/antigravity-cli/antigravity-oauth-token` |

Two accounts of one provider cannot share a `dir`. For the default directory write
`dir = "default"`; juggler rejects `~/.claude`, `~/.codex` and, for agy, `~`. Claude Code treats an
explicit `CLAUDE_CONFIG_DIR=~/.claude` differently from an unset one (it then looks for
`.claude.json` inside that directory instead of in your home directory), so the default login is
only reached by leaving the variable unset.

agy has no variable for its login directory, so a second agy account is a second home directory,
and its sessions run with `HOME` set to it. juggler finds a Codex login only in `auth.json`; a
Codex configured to keep its login in the system keyring shows as having none.

## `[daemon]`

| Key           | Type    | Default | Meaning                                                                                                 |
| ------------- | ------- | ------- | ------------------------------------------------------------------------------------------------------- |
| `interval`    | seconds | `180`   | Time between probes of every account. At least 30.                                                      |
| `stale_after` | seconds | `1800`  | How long a reading stays usable. After that the account counts as unknown. Must be at least `interval`. |

A running daemon reads `interval` once, when it starts. After changing it, restart the daemon:
`juggler service install` does that for the service. Every other key is read again on each pass.

## `[keepalive]`

An account you do not use for a while can lose its sign-in when its access token expires
unrefreshed. Keepalive starts a one-line session shortly before that happens, which makes Claude
Code refresh the token.

| Key       | Type    | Default           | Meaning                                      |
| --------- | ------- | ----------------- | -------------------------------------------- |
| `enabled` | boolean | `true`            | Turn keepalive sessions on or off.           |
| `model`   | string  | `"haiku"`         | Model for the keepalive session.             |
| `claude`  | string  | `commands.claude` | The Claude Code executable, by name or path. |

## `[commands]`

The command for each provider, by name or path. `juggler run` starts it when you give no command,
and juggler reads Codex and agy usage through it. Set a path when the daemon runs with a shorter
`PATH` than your shell, as a systemd or launchd service does.

| Key      | Default    | Meaning                                                     |
| -------- | ---------- | ----------------------------------------------------------- |
| `claude` | `"claude"` | Claude Code. `keepalive.claude` defaults to this.           |
| `codex`  | `"codex"`  | Codex. juggler runs `codex app-server` to read usage.       |
| `agy`    | `"agy"`    | Antigravity. juggler runs `agy usage --json` to read usage. |

An account whose command cannot start is closed with the reason `could not start <command>`, and
opens again with the next probe that succeeds.

## `[alerts]`

| Key             | Type    | Default | Meaning                                                                              |
| --------------- | ------- | ------- | ------------------------------------------------------------------------------------ |
| `near_full_pct` | percent | `90`    | Alert when an account's weekly or model window reaches this, at most every 12 hours. |
| `command`       | string  | none    | A command run for each alert, in addition to the entry in `juggler events`.          |

`command` runs with `/bin/sh` in the daemon's environment. The alert text, `<account>: <message>`,
is in `$JUGGLER_ALERT`. A TOML literal string (single quotes) needs no escaping:

```toml
command = 'notify-send juggler "$JUGGLER_ALERT"'
```

`notify-send` is Linux only. On macOS:

```toml
command = 'osascript -e "display notification \"$JUGGLER_ALERT\" with title \"juggler\""'
```

## Saving

When juggler rewrites the file it checks the new content first and refuses to write anything it
could not load again. It writes to a temporary file with mode `0600` and renames it into place, so
the file is never half written, and keeps the previous version next to it as `config.toml.bak`.
Comments you added by hand are not kept; the rewritten file carries its own.

## Full example

```toml
[routing]
strategy = "ordered"
fallback_model = "sonnet"

[routing.pins]
ci = "work"
"nightly build" = "spare"

[limits]
max_session_pct = 90
max_weekly_pct = 97.5
max_model_pct = 90
slow_session_pct = 75

[models.opus]
max_pct = 85

[models.haiku]
deny = true

[daemon]
interval = 120
stale_after = 900

[keepalive]
enabled = false
model = "sonnet"
claude = "/opt/claude/bin/claude"

[commands]
codex = "/usr/local/bin/codex"

[alerts]
near_full_pct = 85
command = 'notify-send juggler "$JUGGLER_ALERT"'

[[accounts]]
name = "work"
dir = "default"

[[accounts]]
name = "personal"
dir = "~/.claude-personal"
weight = 2
max_weekly_pct = 80

[[accounts]]
name = "spare"
dir = "/srv/claude/spare"
enabled = false

[[accounts]]
name = "chatgpt"
provider = "codex"
dir = "default"
```

Here `personal` gets twice the share it would otherwise have, keeps a fifth of its week free, and
uses the other ceilings from `[limits]`. `spare` is kept in the file but never used. `chatgpt` is
the Codex login in `~/.codex`, and takes only Codex sessions. Opus sessions
stop at 85% of an account's Opus window, and Haiku requests are routed as Sonnet.
