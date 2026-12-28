# Commands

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
([details](routing.md#which-model-a-request-is-for)).
