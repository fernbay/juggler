# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/2.0.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, a minor version may change
the config file or the `--json` envelope; such changes are listed under **Changed**.

## [Unreleased]

### Changed

- A release's `SHA256SUMS` also lists the npm tarball.
- Links point to github.com/fernbay/juggler, the repository's new name.

## [0.2.1] - 2026-12-14

The 0.2.0 release build stopped when no macOS Intel runner picked up one of its jobs, so 0.2.0 was
never published. 0.2.1 is the first published version with the 0.2.0 changes listed below: Codex and
Antigravity accounts, `--provider`, and the `[commands]` table. juggler itself is unchanged since
0.2.0; a Codex probe test now also passes on macOS.

## [0.2.0] - 2026-12-14

### Added

- Codex and Antigravity accounts. An account's `provider` is `claude` (the default), `codex` or
  `agy`. juggler reads Codex usage through `codex app-server` and agy usage through
  `agy usage --json`, without starting a session.
- `--provider` on `run` and `pick`, and `provider` on the `juggler_pick` MCP tool. Without it, a
  `gpt` model routes to Codex, a `gemini` model to agy, and anything else to Claude.
- `juggler run` without a command starts the provider's CLI, with `--model` for Codex and agy. A
  command that is one of the provider CLIs, as in `juggler run -- codex exec "..."`, picks that
  provider.
- A `[commands]` table naming the `claude`, `codex` and `agy` executables.
- `account add --provider`, and `init` finds logins in `~/.codex`, `~/.codex-*`, the agy home
  directory and `~/.agy-*`.
- agy meters model groups separately, so juggler keeps a weekly and a 5-hour window per family for
  it and closes one family without closing the others.

### Changed

- `--json` output adds `provider` to accounts and decisions, and `sessions` (5-hour windows per
  family) to `status` accounts.
- `status` shares add up to 100% within each provider, and the table gains a provider column when
  the config has more than one provider.
- `pick` prints the provider after the account when the config has more than one provider.
- An account whose provider's command cannot start is closed with `could not start <command>`.
- `keepalive.claude` defaults to `commands.claude`.
- The status line shows Claude accounts only.
- `pick --env` and `--shell` refuse an agy account, whose sessions need their own `HOME`.
- Sessions started by `juggler run` get `HOME` set to the real home directory. On agy accounts
  `HOME` is the account's directory, and `JUGGLER_HOME` keeps the real one for juggler.
- The probe-failure event names the failure's detail.

## [0.1.1] - 2026-12-07

### Changed

- The npm package is now `@fernbay/juggler`. `@rollhome/juggler` is deprecated; install the new
  name to keep receiving updates.

## [0.1.0] - 2026-11-28

### Added

- Routing across Claude subscriptions by weekly rate, with session, weekly and per-model ceilings,
  a slow-down in a busy 5-hour window, weights, pins, `balance` and `ordered` strategies, and a
  fallback model.
- Usage readings from the Claude usage endpoint, with defensive parsing of the current and the older
  response shape.
- Markers for accounts a session found limited, honouring a reset time stated in the limit message,
  and `classify` for finished session logs.
- The daemon: periodic probes, marker clearing, near-full alerts and keepalive sessions for idle
  accounts, installable under systemd --user or launchd.
- `juggler run` to start Claude Code, or any command, as the chosen account.
- `init`, `account add|list|remove`, `status`, `pick`, `limited`, `classify`, `daemon`, `tick`,
  `events`, `doctor`, `statusline`, `mcp`, `service` and `skill` commands, with `--json` output.
- A read-only MCP server, a Claude Code skill, and a status line command.
- On macOS, each account's login is read from the Keychain item Claude Code keeps for its config
  directory when the directory has no `.credentials.json`.
- Standalone binaries for Linux and macOS on x64 and arm64.

[Unreleased]: https://github.com/fernbay/juggler/compare/v0.2.1...HEAD
[0.2.1]: https://github.com/fernbay/juggler/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/fernbay/juggler/compare/ad4c390...v0.2.0
[0.1.1]: https://github.com/fernbay/juggler/compare/v0.1.0...ad4c390
[0.1.0]: https://github.com/fernbay/juggler/releases/tag/v0.1.0
