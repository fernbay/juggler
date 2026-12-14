---
name: juggler
description: Check subscription usage across the user's Claude, Codex and Antigravity accounts and start agent sessions on the account with the most room, using juggler. Use when the user asks about usage, limits, remaining allowance or which account to use; before starting headless or long-running Claude Code, Codex or agy sessions; when a session reports a usage limit; or when juggler itself misbehaves.
---

# juggler

juggler knows each of the user's subscriptions (accounts), each with a provider: `claude` (Claude
Code), `codex` (Codex) or `agy` (Antigravity). It reads their usage and picks an account for a new
session. It never moves a running session. When this session was started by
`juggler run`, `JUGGLER_ACCOUNT` holds the account it runs on.

## Reading usage

When the juggler MCP server is connected, prefer its read-only tools; otherwise use the CLI.

| Question                                | MCP tool                                             | CLI                                   |
| --------------------------------------- | ---------------------------------------------------- | ------------------------------------- |
| How much is left on each account?       | `juggler_status`                                     | `juggler status --json`               |
| Which account would a session use?      | `juggler_pick` with `{ client?, model?, provider? }` | `juggler pick --model <model> --json` |
| What happened recently (alerts, limits) | `juggler_events` with `{ limit? }`                   | `juggler events --limit 20`           |

Report usage as short sentences: each account's weekly percentage, the requested model's window
when it has one, and whether it is open. When an account is closed, quote its reason (`weekly at 97%
(ceiling 95%)`, `limited until ...`). Do not round a closed account up to "almost available".

## Starting sessions

Start new Claude Code sessions through juggler so they land on an open account:

```sh
juggler run --client <name> --model <model> -- claude -p "<prompt>"
```

- `--client` is a stable name for the caller (a job, a script, a worker). The same client keeps
  landing on the same account while usage is steady, and a pin in the config applies to it.
- `--model` is optional; leave it out when the user does not care. Without it juggler routes for
  `ANTHROPIC_MODEL` when that is set. Never put `--model` after `--` in the command: routing does
  not see it. With a `fallback_model` in the config, juggler may resolve a different model and
  says so.
- Exit code 3 means no account is open; the message says why for each one. Add `--wait` only when
  the user wants the command to wait for an account to open. Once the command has started, `run`
  exits with the command's own code, so 1, 2 and 3 are juggler's only when it started nothing. A
  script that must tell them apart runs `juggler pick --client <name>` first, or checks
  `JUGGLER_ACCOUNT` inside the command, as `examples/fleet-loop.sh` does.
- `juggler pick --client <name> --shell` prints the same decision as environment assignments, for
  scripts that start Claude Code themselves.
- A model picks its provider: `--model gpt-6.3-astra` routes to a Codex account and
  `--model gemini-4-neon-high` to an agy account. `--provider` chooses one explicitly, for example
  `--provider agy --model claude-opus-5-5-high`. Without a command after `--`, juggler starts that
  provider's CLI and passes it the model.

## After a session hits a limit

If a session's output ends with a usage-limit message, record it so the next pick avoids that
account:

```sh
juggler classify <log> --seconds <how long it ran>   # prints: limit <line>, config <line> or none
juggler limited <account> --model <model> --message "<the limit line>"
```

A reset time stated in the message ("resets 3pm (Europe/Paris)") is honoured. A `config` result
means a bad model or command setting, not a limit: fix the command instead of retrying it.

## Changing configuration

Configuration lives in one TOML file. Its first line links the documentation of every key for the
installed version (also at https://github.com/rollhome/juggler/blob/main/docs/configuration.md).
Show the user the change and ask before editing it, adding or removing accounts, or changing pins
and ceilings. `juggler account add <name>` prints a sign-in command: give it to the user to run in
their own terminal. Never sign in for them.

## Troubleshooting

Start with `juggler doctor`; it checks the config, every login and token, the usage endpoint, the
daemon and Claude Code.

| Symptom                                       | Likely cause and fix                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| An account shows `no credentials`             | It was never signed in, or in a different directory. Run the sign-in command `account add` printed.         |
| `probe failed: unauthorized`, doctor `warn`   | The access token lapsed while idle. The next session or the keepalive (on by default) refreshes it.         |
| `sign-in expired; run /login`, `signed_out`   | The login was refused or its sign-in expired; juggler skips it. The user signs in, then `status --refresh`. |
| Every account `unknown` or `reading is stale` | The daemon is not running: `juggler service status`, then `juggler service install` or `juggler tick`.      |
| Every probe fails while logins are fine       | The undocumented usage endpoint may have changed. Routing still works on shares and markers.                |
| `another juggler daemon is running`           | Another daemon already holds the lock. That is expected when the service is installed.                      |
| Old behaviour after an update                 | The daemon still runs the previous version. `juggler service install` restarts it on the new one.           |
| Sessions use an API key instead               | `juggler run` removes API key and token variables; sessions started without it keep them.                   |

## Rules

- Never open, print or copy a stored login or a Keychain entry, and never repeat anything that
  looks like a token.
- Do not start `juggler daemon` in the foreground of this session; use the service.
- Do not run `juggler init --force` unless the user asks for it: it replaces the config.
