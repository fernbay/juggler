# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/2.0.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until 1.0, a minor version may change
the config file or the `--json` envelope; such changes are listed under **Changed**.

## [Unreleased]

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

[Unreleased]: https://github.com/rollhome/juggler/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/rollhome/juggler/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/rollhome/juggler/releases/tag/v0.1.0
