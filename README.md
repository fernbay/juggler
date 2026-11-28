# <img src=".claude-plugin/icon.png" width="36" height="36" align="top" alt=""> juggler

[![CI](https://github.com/Rollhome/juggler/actions/workflows/ci.yml/badge.svg)](https://github.com/Rollhome/juggler/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@rollhome/juggler)](https://www.npmjs.com/package/@rollhome/juggler)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Route Claude Code sessions across several Claude subscriptions by live usage, with limits you
choose.

If you have more than one Claude subscription (say a work plan and a personal one), you end up
switching logins by hand, guessing which account still has room this week, and finding out from a
rejected session that you guessed wrong. juggler does the bookkeeping: a small daemon reads each
account's usage every few minutes, and when you start a session it picks the account with the most
room left before its weekly reset, then starts Claude Code signed in as that account.

- Works with Claude Code's own logins. One config directory per subscription, nothing to proxy.
- Ceilings you set: stop using an account at 90% of its week, keep Opus under 85%, avoid accounts
  deep into their 5-hour window.
- Pins, a fallback model, and markers for accounts that just told you they are limited.
- A CLI, a background daemon, an MCP server, a Claude Code skill and plugin, and a status line.

juggler is unofficial and not affiliated with Anthropic. See [Privacy and safety](#privacy-and-safety).

## Install

You need Claude Code and Linux or macOS. With Node 22.19 or newer, install from npm with the
package manager you use:

```sh
npm install -g @rollhome/juggler
pnpm add -g @rollhome/juggler
bun add -g @rollhome/juggler
```

Without Node, use a standalone binary: `juggler-linux-x64`, `juggler-linux-arm64`,
`juggler-darwin-x64` or `juggler-darwin-arm64`.

```sh
target=linux-x64
mkdir -p ~/.local/bin
curl -fsSLO "https://github.com/Rollhome/juggler/releases/latest/download/juggler-$target"
curl -fsSLO "https://github.com/Rollhome/juggler/releases/latest/download/SHA256SUMS"
grep " juggler-$target\$" SHA256SUMS | shasum -a 256 -c -
install -m 0755 "juggler-$target" ~/.local/bin/juggler
```

[SETUP.md, section 2B](SETUP.md#2-install-juggler) maps `uname` to the target name and shows how
to check the build provenance with `gh attestation verify`.

To try it before installing, `npx @rollhome/juggler doctor` (or `bunx`) runs it once.
`juggler service install` and the Claude Code plugin need a permanent install, because they keep
calling the `juggler` they were set up with.

## Quickstart

```sh
juggler init                      # finds the logins you already have
juggler account add personal      # one more subscription; prints the sign-in command to run
juggler doctor                    # checks every login against the endpoint, and Claude Code
juggler service install           # runs the daemon in the background
juggler status                    # every account, its windows, open or closed and why

juggler run                       # interactive Claude Code on the best account right now
juggler run --model opus -- claude -p "Summarise CHANGELOG.md"
```

Or let Claude Code do it: open a session and say

> Read https://raw.githubusercontent.com/Rollhome/juggler/main/SETUP.md and set up juggler for me.

[SETUP.md](SETUP.md) is written as instructions for Claude, with a verification step after each
one. The only thing you do yourself is sign in to each account in your browser.

## How routing works

```
  every 3 minutes                                  when a session starts

  daemon ── reads usage ──▶ api.anthropic.com      juggler run --model opus
     │      (each account's own token)                       │
     ▼                                                       ▼
  state: readings, markers ───────────────────────▶ router: for each account
                                                      closed?  marker, lock, ceiling
                                                      rate  =  % of week left / hours to reset
                                                      share =  rate x weight
                                                             │
                                                             ▼
                                          claude, with CLAUDE_CONFIG_DIR = chosen account
```

Each account gets a **rate**: how many percent of its weekly allowance it can still spend per hour
before its reset without crossing your ceiling. An account at 60% with 40 hours to go has
`(100 - 60) / 40 = 1.0` per hour; one at 30% with 100 hours to go has `0.7`. The first account gets
more of the new sessions even though it is fuller, because its unused allowance disappears sooner.

An account is **closed** while a marker says it is limited, while it is locked, while its 5-hour
window is at its ceiling, or when the week or the requested model's own window is at its ceiling.
An account deep into its 5-hour window takes half its share. An account with no fresh reading gets
the average share instead of being skipped.

Among open accounts, `balance` (the default) gives each caller a stable account in proportion to
the shares, and `ordered` takes the first open account in your config. A pin sends one caller to
one account whenever it is open. When nothing is open for a model, a `fallback_model` can take
over; otherwise juggler says exactly why every account is closed and exits with code 3.

[docs/routing.md](docs/routing.md) walks through these rules with worked examples.

## Commands

Every command that prints data takes `--json` and prints `{ "juggler": 1, "data": ... }`, with
times as ISO 8601 UTC strings. stdout is data, stderr is progress and notices. Exit codes: 1 error,
2 usage, 3 no account open. `run` exits with its command's code once the command has started; 1, 2
and 3 are juggler's own only when it starts nothing.

| Command                                                        | Purpose                                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `init [--force]`                                               | Write a config, detecting the Claude Code config directories that already hold a login      |
| `account add <name> [--dir] [--share <files>]`                 | Create a config directory, link your shared Claude Code files into it, print the login step |
| `account list`, `account remove <name>`                        | List or remove accounts                                                                     |
| `status [--refresh] [--json]`                                  | Every account's windows, open or closed and why, share, token time left, recent sessions    |
| `pick [--client] [--model] [--json\|--env\|--shell]`           | The routing decision; exit 3 when nothing is open                                           |
| `run [--client] [--model] [--wait] -- <cmd>`                   | Launch a command (default `claude`) as the picked account                                   |
| `limited <account> [--model] [--for <dur>] [--message <text>]` | Mark an account as limited; a reset time stated in the message is honoured                  |
| `classify <log> [--seconds n]`                                 | Print `limit <line>`, `config <line>` or `none` for a finished session log                  |
| `daemon`, `tick`                                               | The background loop, or one pass of it                                                      |
| `events [--limit\|-n <n>]`                                     | Recent events: alerts, token refreshes, markers set and cleared                             |
| `doctor`                                                       | Check config, every account's login and token, the endpoint, the daemon, Claude Code        |
| `statusline`                                                   | One line for Claude Code's `statusLine`                                                     |
| `mcp`                                                          | Stdio MCP server                                                                            |
| `service install\|uninstall\|status`                           | Run the daemon under systemd --user (Linux) or launchd (macOS)                              |
| `skill install [--dir]`                                        | Install the Claude Code skill                                                               |

Shell completions: `juggler --completions bash` (or `zsh`, `fish`) prints a script to source from
your shell's startup file, for example `source <(juggler --completions bash)` in `~/.bashrc`.

`juggler run` sets `CLAUDE_CONFIG_DIR` for the chosen account (and leaves it unset for the login
in `~/.claude`), `ANTHROPIC_MODEL` when a model was resolved, and `JUGGLER_ACCOUNT`. It removes
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the other token
overrides from the child's environment, with a notice, because Claude Code would prefer them over
the account's login. It refuses to start while a provider switch such as `CLAUDE_CODE_USE_BEDROCK`
is on. Without `--model` it routes for `ANTHROPIC_MODEL` when that is set; a `--model` inside the
command, or a `model` in `settings.json`, is not seen by routing
([details](docs/routing.md#which-model-a-request-is-for)).

## Updating

```sh
npm install -g @rollhome/juggler@latest   # or: pnpm add -g, bun add -g; or download the binary again
claude plugin marketplace update juggler  # if you use the plugin
claude plugin update juggler@juggler
juggler service install                   # restarts the daemon on the new version
```

The daemon keeps running the version it started with until it restarts, and its service file
names the absolute paths of the `node` and `juggler` it was installed with. Run
`juggler service install` again after every update, and after switching Node versions with a
version manager such as nvm or fnm, so the service restarts on the right files.

## Claude Code integration

All of this is optional; `juggler run` works on its own. Details in
[docs/claude-code.md](docs/claude-code.md).

- **Plugin** (skill and MCP server in one step):
  `claude plugin marketplace add Rollhome/juggler`, then `claude plugin install juggler@juggler`.
  It reaches every account that `juggler account add` created, since they share `~/.claude`'s
  settings and plugins. An account `juggler init` found in a directory of its own needs the same
  commands with `CLAUDE_CONFIG_DIR=<dir>` in front.
- **MCP server**, read-only tools `juggler_status`, `juggler_pick` and `juggler_events`:
  `claude mcp add --transport stdio --scope user juggler -- juggler mcp`.
- **Skill**, so Claude knows when to check usage and how to start sessions through juggler:
  `juggler skill install`.
- **Status line**, showing every account's week at a glance, for example
  `juggler work* 72% wk  personal 37% wk` (`*` marks the account of the current session). In
  `~/.claude/settings.json`:

  ```json
  { "statusLine": { "type": "command", "command": "juggler statusline" } }
  ```

## Configuration

One TOML file, `~/.config/juggler/config.toml` by default. `juggler init` writes a commented
starting point. Every key, its default and a full example are in
[docs/configuration.md](docs/configuration.md).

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

## Privacy and safety

**What juggler reads.** Its own config and state; each account's `.credentials.json` in that
account's Claude Code config directory (the access token, its expiry times and the subscription
type), or on macOS, when that file is absent, the same entry from the login Keychain item Claude
Code keeps for that directory (`security find-generic-password`); the
status JSON Claude Code passes to `juggler statusline`; and session logs you hand to
`juggler classify`.

**Where the token goes.** Nowhere but `api.anthropic.com`. It is held in memory as a redacted
value and unwrapped only to build the `Authorization` header of one request:
`GET https://api.anthropic.com/api/oauth/usage`, sent with `User-Agent: juggler/<version>`.
juggler never presents itself as Claude Code, never refreshes or rotates a token itself, never
writes a token to disk, a log or an event, and never sends anything else anywhere. There is no
telemetry. The endpoint override used by tests accepts only `https:` or a loopback `http:` URL, so a
token cannot be sent in clear text to another host.

**What it writes.** Its config file and a state directory (mode 0700, files 0600) with usage
readings, events, markers and a record of each `juggler run`. No email address, account id,
organisation id or token is stored or printed; accounts appear under the names you gave them.

**What it starts.** `juggler run` starts the command you give it. The daemon's keepalive (on by
default, see [configuration](docs/configuration.md#keepalive)) starts a one-line `claude -p`
session for an account whose access token is about to expire unused, so that Claude Code refreshes
it the usual way.

**The usage endpoint is undocumented.** It is the one Claude Code's own usage view uses. Anthropic
may change or remove it at any time. juggler parses it defensively; if it stops answering, accounts
show as unknown and routing falls back to shares set by your weights, plus your markers, until
juggler is updated.

**Your accounts, Anthropic's terms.** juggler does not raise any limit, share any login or route
anyone else's traffic: each session runs under one of your own logins and counts against that
account like any other. Use it only with subscriptions you own, and within
[Anthropic's terms](https://www.anthropic.com/legal) for those subscriptions. Whether running
several subscriptions suits your situation is between you and those terms.

juggler is an independent project. It is not made, endorsed or supported by Anthropic. Claude and
Claude Code are trademarks of Anthropic.

## FAQ

**Does juggler sit between Claude Code and Anthropic?** No. It only decides which login a new
session starts with. Once Claude Code is running, juggler is not involved.

**Can it move a running session to another account?** No. A session stays on the account it
started on. Use `juggler run --wait` or a loop like
[examples/fleet-loop.sh](examples/fleet-loop.sh) to start the next session elsewhere.

**Does it work with API keys?** No. It routes between Claude subscription logins. API usage is
billed per token and has no weekly window to balance.

**Windows?** Not natively. Linux and macOS, x64 and arm64. Under WSL juggler behaves as on Linux;
`juggler service install` needs systemd enabled in WSL.

More in [docs/faq.md](docs/faq.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Security issues: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
