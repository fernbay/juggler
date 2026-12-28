# <img src=".github/logo.png" width="36" height="36" align="top" alt=""> juggler

[![CI](https://github.com/fernbay/juggler/actions/workflows/ci.yml/badge.svg)](https://github.com/fernbay/juggler/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@fernbay/juggler)](https://www.npmjs.com/package/@fernbay/juggler)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

juggler runs Claude Code, Codex and Antigravity (`agy`) across several subscriptions. When you start
a session, it picks the account with the most unused allowance per hour until its weekly reset and
starts the agent signed in as that account.

It uses the login each CLI already has, so there is no proxy between the agent and its provider.

## Installation

juggler runs on Linux and macOS and needs Node 22.19 or newer.

```sh
npm install -g @fernbay/juggler
```

There are also standalone binaries on the [releases page](https://github.com/fernbay/juggler/releases)
that don't need Node. [SETUP.md](SETUP.md#2-install-juggler) shows how to verify them.

## Usage

```sh
juggler init                      # find the logins you already have
juggler account add personal      # add another subscription
juggler doctor                    # check every login
juggler service install           # read usage in the background
juggler status                    # show usage for every account
```

Then start your agents through `juggler run`:

```sh
juggler run                       # Claude Code
juggler run --model gpt-6.3-astra # Codex
juggler run --model opus -- claude -p "Summarise CHANGELOG.md"
```

Use `--provider codex` or `--provider agy` with `juggler account add` for ChatGPT and Google
subscriptions. All commands are listed in [docs/commands.md](docs/commands.md).

You can also ask Claude Code to do the setup:

> Read https://raw.githubusercontent.com/fernbay/juggler/main/SETUP.md and set up juggler for me.

## How it picks an account

A background service reads the usage of every account every three minutes. juggler divides what is
left of an account's week by the hours until it resets, and accounts with a higher result get more
of the new sessions. An account that has reached its limit is skipped until it resets.

A session stays on the account it started on. [docs/routing.md](docs/routing.md) has the full rules
and worked examples.

## Configuration

`juggler init` writes `~/.config/juggler/config.toml`:

```toml
[routing]
strategy = "balance"
fallback_model = "sonnet"

[limits]
max_weekly_pct = 95

[[accounts]]
name = "work"
dir = "default"

[[accounts]]
name = "personal"
dir = "~/.claude-personal"
```

[docs/configuration.md](docs/configuration.md) describes every setting.

## Claude Code integration

juggler has an MCP server, a skill and a status line for Claude Code:

```sh
claude mcp add --transport stdio --scope user juggler -- juggler mcp
juggler skill install
```

See [docs/claude-code.md](docs/claude-code.md) for the status line and the available tools.

## Updating

```sh
npm install -g @fernbay/juggler@latest
juggler service install           # restart the service on the new version
```

## Privacy

juggler sends a Claude token only to `api.anthropic.com`, to read usage. It never opens the login
files of Codex and agy, never stores a token, and has no telemetry.
[docs/privacy.md](docs/privacy.md) lists everything it reads, writes and starts.

Use it only with subscriptions you own and within each provider's terms. juggler is not affiliated
with Anthropic, OpenAI or Google.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). There are answers to common questions in the
[FAQ](docs/faq.md), and security issues go through [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
