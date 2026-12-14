# <img src=".github/logo.png" width="36" height="36" align="top" alt=""> juggler

[![CI](https://github.com/rollhome/juggler/actions/workflows/ci.yml/badge.svg)](https://github.com/rollhome/juggler/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@fernbay/juggler)](https://www.npmjs.com/package/@fernbay/juggler)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Start each coding-agent session on a subscription that still has room: Claude Code on
Claude plans, Codex on ChatGPT plans, and Antigravity (`agy`) on Google plans.

It is for people who pay for more than one subscription, say a work plan and a personal one. A
small daemon reads each account's usage every three minutes. When you start a session through
`juggler run`, juggler chooses an account by how much of its week it can still spend before the
reset, then starts the agent signed in as that account.

- Uses each CLI's own login. One directory per subscription, and no proxy between the agent and
  its provider.
- Ceilings you set, for example: stop using an account at 90% of its week, or keep Opus under 85%.
- Pins, a fallback model, and markers: a marker records that a session on an account was just
  refused for hitting a limit, so new sessions avoid it until the limit resets.
- A CLI, a background daemon, an MCP server, a Claude Code skill, and a status line.

juggler is not affiliated with Anthropic, OpenAI or Google. See
[Privacy and safety](#privacy-and-safety).

## Install

You need Linux or macOS and the agent CLIs you use: Claude Code, Codex or agy. With Node 22.19 or
newer, install from npm with the package manager you use:

```sh
npm install -g @fernbay/juggler
pnpm add -g @fernbay/juggler
bun add -g @fernbay/juggler
```

Without Node, use a standalone binary: `juggler-linux-x64`, `juggler-linux-arm64`,
`juggler-darwin-x64` or `juggler-darwin-arm64`.

```sh
target=linux-x64
mkdir -p ~/.local/bin
curl -fsSLO "https://github.com/rollhome/juggler/releases/latest/download/juggler-$target"
curl -fsSLO "https://github.com/rollhome/juggler/releases/latest/download/SHA256SUMS"
grep " juggler-$target\$" SHA256SUMS | shasum -a 256 -c -
install -m 0755 "juggler-$target" ~/.local/bin/juggler
```

[SETUP.md, section 2, option B](SETUP.md#2-install-juggler) maps `uname` to the target name and shows how
to check the build provenance with `gh attestation verify`.

To try it before installing, `npx @fernbay/juggler doctor` (or `bunx`) runs it once.
`juggler service install`, the MCP server and the skill need a permanent install, because they keep
calling the `juggler` they were set up with.

## Quickstart

```sh
juggler init                      # finds the logins you already have
juggler account add personal      # one more subscription; prints the sign-in command to run
juggler doctor                    # probes every login once and checks each CLI
juggler service install           # runs the daemon in the background
juggler status                    # every account, its windows, open or closed and why

juggler run                       # interactive Claude Code on the chosen account
juggler run --model opus -- claude -p "Summarise CHANGELOG.md"
juggler run --model gpt-6.3-astra # Codex on the chosen ChatGPT account
```

For a second Codex or agy subscription, add `--provider codex` or `--provider agy` to
`juggler account add`.

Or let Claude Code do it: open a session and say

> Read https://raw.githubusercontent.com/rollhome/juggler/main/SETUP.md and set up juggler for me.

[SETUP.md](SETUP.md) is written as instructions for Claude, with a verification step after each
one. The only thing you do yourself is sign in to each account in your browser.

## How routing works

```
  every 3 minutes                                  when a session starts

  daemon ── reads usage ──▶ Claude: api.anthropic.com   juggler run --model opus
     │                      Codex:  codex app-server              │
     │                      agy:    agy usage --json              │
     ▼                                                            ▼
  state: readings, markers ────────────────────────▶ router: the provider's accounts
                                                       closed?  marker, lock, ceiling
                                                       rate  =  % of week left / hours to reset
                                                       share =  rate x weight
                                                              │
                                                              ▼
                                   claude (or codex, agy) signed in as the chosen account
```

A session goes to an account of one provider: `--provider` when given, else the CLI named after
`--` (`juggler run -- codex`), else the provider of the model (`gpt-*` to Codex, `gemini-*` to
agy), else Claude.

Each account gets a **rate**: the percent of its week it can still spend per hour before the reset
without crossing your weekly ceiling. With the default ceiling of 100%, an account at 60% with 40
hours to go has `(100 - 60) / 40 = 1.0` per hour; one at 30% with 100 hours to go has `0.7`. The
first account gets more of the new sessions even though it is fuller, because its unused allowance
disappears sooner. An account's **share** is its rate times its `weight` (1 unless you set it
higher for a larger plan).

An account is **closed** while a marker says it is limited, while the provider reports it locked,
while its 5-hour window is at its ceiling, or when the week or the requested model's own window is
at its ceiling. At 80% of its 5-hour window an account's share is halved. An account with no fresh
reading gets the average share instead of being skipped.

Among open accounts, `balance` (the default) works in two ways. A session started with
`--client <name>` lands on the same account each time while shares hold steady, and many client
names spread across accounts in proportion to the shares. A session without `--client` takes the
account with the largest share. `ordered` takes the first open account in your config. A pin sends
one client to one account whenever it is open. When nothing is open for a model, a
`fallback_model` can take over; otherwise juggler prints why each account is closed and exits with
code 3.

[docs/routing.md](docs/routing.md) walks through these rules with worked examples.

## Commands

Every command that prints data takes `--json` and prints `{ "juggler": 1, "data": ... }`, with
times as ISO 8601 UTC strings. stdout is data, stderr is progress and notices. Exit codes: 1 error,
2 usage, 3 no account open. `run` exits with its command's code once the command has started; 1, 2
and 3 are juggler's own only when it starts nothing.

| Command                                                           | Purpose                                                                                     |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `init [--force]`                                                  | Write a config, detecting the Claude Code config directories that already hold a login      |
| `account add <name> [--provider] [--dir] [--share <files>]`       | Create the account's directory, link shared Claude Code files into it, print the login step |
| `account list`, `account remove <name>`                           | List or remove accounts                                                                     |
| `status [--refresh] [--json]`                                     | Every account's windows, open or closed and why, share, token time left, recent sessions    |
| `pick [--client] [--model] [--provider] [--json\|--env\|--shell]` | The routing decision; exit 3 when nothing is open                                           |
| `run [--client] [--model] [--provider] [--wait] -- <cmd>`         | Launch a command (default: the provider's CLI) as the picked account                        |
| `limited <account> [--model] [--for <dur>] [--message <text>]`    | Mark an account as limited; a reset time stated in the message is honoured                  |
| `classify <log> [--seconds n]`                                    | Print `limit <line>`, `config <line>` or `none` for a finished session log                  |
| `daemon`, `tick`                                                  | The background loop, or one pass of it                                                      |
| `events [--limit\|-n <n>]`                                        | Recent events: alerts, token refreshes, markers set and cleared                             |
| `doctor`                                                          | Check config, every account's login with one probe, the daemon and each CLI                 |
| `statusline`                                                      | One line for Claude Code's `statusLine`                                                     |
| `mcp`                                                             | Stdio MCP server                                                                            |
| `service install\|uninstall\|status`                              | Run the daemon under systemd --user (Linux) or launchd (macOS)                              |
| `skill install [--dir]`                                           | Install the Claude Code skill                                                               |

Shell completions: `juggler --completions bash` (or `zsh`, `fish`) prints a script to source from
your shell's startup file, for example `source <(juggler --completions bash)` in `~/.bashrc`.

`juggler run` points the agent at the chosen account with `CLAUDE_CONFIG_DIR` or `CODEX_HOME`,
which it removes from the environment for the default login in `~/.claude` or `~/.codex`. agy has
no such variable, so a second agy account is a second home directory, and its sessions run with
`HOME` set to it. juggler also sets `JUGGLER_ACCOUNT`. Without a command it starts the provider's CLI, and passes Codex and agy the
model as `--model`. For Claude Code it sets `ANTHROPIC_MODEL` when a model was resolved, and removes
`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the other token
overrides from the child's environment, with a notice, because Claude Code would prefer them over
the account's login. It refuses to start while a provider switch such as `CLAUDE_CODE_USE_BEDROCK`
is on. Without `--model` it routes for `ANTHROPIC_MODEL` when that is set; a `--model` inside the
command, or a `model` in `settings.json`, is not seen by routing
([details](docs/routing.md#which-model-a-request-is-for)).

## Updating

```sh
npm install -g @fernbay/juggler@latest   # or: pnpm add -g, bun add -g; or download the binary again
juggler service install                   # restarts the daemon on the new version
```

The daemon keeps running the version it started with until it restarts, and its service file
names the absolute paths of the `node` and `juggler` it was installed with. Run
`juggler service install` again after every update, and after switching Node versions with a
version manager such as nvm or fnm, so the service restarts on the right files.

## Claude Code integration

`juggler run` works without these. Details in [docs/claude-code.md](docs/claude-code.md).

- **MCP server**, read-only tools `juggler_status`, `juggler_pick` and `juggler_events`:
  `claude mcp add --transport stdio --scope user juggler -- juggler mcp`.
- **Skill**, so Claude knows when to check usage and how to start sessions through juggler:
  `juggler skill install`.
- **Status line**, showing every Claude account's week at a glance, for example
  `juggler work* 72% wk  personal 37% wk` (`*` marks the account of the current session). In
  `~/.claude/settings.json`:

  ```json
  { "statusLine": { "type": "command", "command": "juggler statusline" } }
  ```

## Configuration

One TOML file, `~/.config/juggler/config.toml` by default, which `juggler init` writes with a
comment on each setting. `dir = "default"` names the CLI's own login (`~/.claude` for Claude Code).
Every key, its default and a full example are in [docs/configuration.md](docs/configuration.md).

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
`juggler classify`. For Codex and agy accounts it checks only that the login file exists
(`auth.json`, `.gemini/antigravity-cli/antigravity-oauth-token`) and never opens it.

**Where the token goes.** A Claude token goes nowhere but `api.anthropic.com`. It is held in
memory as a redacted value and unwrapped only to build the `Authorization` header of one request:
`GET https://api.anthropic.com/api/oauth/usage`, sent with `User-Agent: juggler/<version>`.
juggler never presents itself as Claude Code, never refreshes or rotates a token itself, never
writes a token to disk, a log or an event, and itself sends no other request. There is no
telemetry. The endpoint override used by tests accepts only `https:` or a loopback `http:` URL, so a
token cannot be sent in clear text to another host. Codex and agy usage is read by running
`codex app-server` (one rate-limit request, no prompt) and `agy usage --json`; each CLI uses its own
login, and juggler never sees the token.

**What it writes.** Its config file and a state directory (mode 0700, files 0600) with usage
readings, events, markers and a record of each `juggler run`. No email address, account id,
organisation id or token is stored or printed; accounts appear under the names you gave them.

**What it starts.** `juggler run` starts the command you give it, or the provider's CLI. The
daemon runs `agy usage --json` to read usage, and starts `codex app-server`, which it stops as
soon as it has answered. Its keepalive (on by default, see [configuration](docs/configuration.md#keepalive))
starts a one-line `claude -p` session for a Claude account whose access token is about to expire
unused, so that Claude Code refreshes it the usual way. That session talks to Anthropic as Claude
Code and uses a few tokens of the account's allowance.

**The usage sources are not stable interfaces.** The Claude endpoint is the one Claude Code's own
usage view uses; the Codex request belongs to its experimental app-server protocol; `agy usage` is a
command meant for people. Each may change at any time. juggler parses them defensively; if one stops
answering, its accounts show as unknown and each gets the average share, still closed by your
markers, until juggler is updated.

**Terms.** juggler does not raise any limit, share any login or route
anyone else's traffic: each session runs under one of your own logins and counts against that
account like any other. Use it only with subscriptions you own, and within the provider's terms
for them ([Anthropic](https://www.anthropic.com/legal), [OpenAI](https://openai.com/policies),
[Google](https://policies.google.com/terms)).

juggler is not made, endorsed or supported by Anthropic, OpenAI or Google. Claude and Claude Code are trademarks of Anthropic; Codex and ChatGPT of OpenAI; Gemini and
Antigravity of Google.

## FAQ

**Does juggler sit between the agent and its provider?** No. It only decides which login a new
session starts with. Once the agent is running, juggler is not involved.

**Can it move a running session to another account?** No. A session stays on the account it
started on. Use `juggler run --wait` or a loop like
[examples/fleet-loop.sh](examples/fleet-loop.sh) to start the next session elsewhere.

**Does it work with API keys?** No. It routes between subscription logins. API usage is billed per
token and has no weekly window to balance.

**Can the daemon read an agy login on another computer?** No. Each account's CLI and login must be
on the computer the daemon runs on.

**Windows?** Not natively. Linux and macOS, x64 and arm64. Under WSL juggler behaves as on Linux;
`juggler service install` needs systemd enabled in WSL.

More in [docs/faq.md](docs/faq.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Security issues: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
