# Claude Code integration

juggler works without any of this: `juggler run` starts Claude Code on the chosen account by
itself. The integrations below let Claude see your usage and start sessions through juggler, and
put every account's week in the status line.

## Starting sessions

```sh
juggler run                                                # interactive, best account now
juggler run --model opus                                   # an Opus session
juggler run --client nightly -- claude -p "Run the tests"  # headless, stable placement
```

The child gets `CLAUDE_CONFIG_DIR` for the account (unset for the login in `~/.claude`),
`ANTHROPIC_MODEL` when a model was resolved, and `JUGGLER_ACCOUNT=<name>`. `ANTHROPIC_API_KEY`,
`ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and the other token, file-descriptor and socket
overrides are removed, with a notice on stderr, because Claude Code prefers them over the account's
login. While a provider switch such as `CLAUDE_CODE_USE_BEDROCK` is on, `juggler run` refuses to
start, because that session would not use a subscription at all. Standard input and output are inherited and the
exit code is passed through.

## The plugin

The repository is its own plugin marketplace. The plugin bundles the skill and the MCP server.

```sh
claude plugin marketplace add Rollhome/juggler
claude plugin install juggler@juggler
```

The `juggler` CLI must be installed and on `PATH`; the plugin's MCP server runs `juggler mcp`. The
plugin needs Claude Code v2.1.76 or later: its manifest names the one host juggler reaches under
`network`, and earlier versions refuse a manifest key they do not know.

Accounts created with `juggler account add` link `settings.json` and `plugins` from `~/.claude`
(creating them there first when they do not exist yet), so a plugin installed once, before or after
the account was added, is enabled for every account.

An account that `juggler init` found in a directory you made yourself keeps its own
`settings.json`, `plugins` and `skills`, so nothing installed in `~/.claude` reaches it. Check with
`realpath <dir>/settings.json <dir>/plugins`; when they do not resolve into `~/.claude`, install
the plugin there as well:

```sh
CLAUDE_CONFIG_DIR=<dir> claude plugin marketplace add Rollhome/juggler
CLAUDE_CONFIG_DIR=<dir> claude plugin install juggler@juggler
```

The marketplace pins the plugin to the tag of the latest release, so the skill and the MCP wiring
match the CLI version npm installs, not unreleased changes on `main`.

Update and remove:

```sh
claude plugin marketplace update juggler
claude plugin update juggler@juggler
claude plugin uninstall juggler@juggler
```

## The MCP server

Use this instead of the plugin, not as well, or the server is registered twice.

```sh
claude mcp add --transport stdio --scope user juggler -- juggler mcp
```

A user-scope server is stored in the config directory's `.claude.json`, which is not shared
between accounts. Register it once per account directory:

```sh
CLAUDE_CONFIG_DIR=~/.claude-personal claude mcp add --transport stdio --scope user juggler -- juggler mcp
```

Check it with `claude mcp get juggler`.

The server speaks MCP over stdio and has three read-only tools. None of them changes configuration
or starts a process.

| Tool             | Input                 | Returns                                                    |
| ---------------- | --------------------- | ---------------------------------------------------------- |
| `juggler_status` | none                  | Accounts, their windows and verdicts, and the daemon's age |
| `juggler_pick`   | `{ client?, model? }` | The routing decision, the same as `juggler pick --json`    |
| `juggler_events` | `{ limit? }`          | Recent events: alerts, token refreshes, markers            |

## The skill

The skill tells Claude when to check usage, how to start sessions through `juggler run`, what to
do after a usage limit, and how to troubleshoot. The plugin includes it; without the plugin:

```sh
juggler skill install              # writes ~/.claude/skills/juggler/SKILL.md
juggler skill install --dir <dir>  # writes <dir>/SKILL.md
```

The standalone binaries do not carry the skill file; with one of those, use the plugin or download
`SKILL.md` from the GitHub release into `~/.claude/skills/juggler/`.

Accounts created with `juggler account add` share `~/.claude/skills`, so one install covers them.
For an account with its own `skills` directory, run
`juggler skill install --dir <dir>/skills/juggler` as well.

## The status line

```json
{
  "statusLine": { "type": "command", "command": "juggler statusline" }
}
```

Add this to `~/.claude/settings.json` (shared by every account `account add` created), and to the
`settings.json` of any account that has its own. The line looks like:

```
juggler work* 72% wk 12% 5h  personal 37% wk
```

`*` marks the account of the current session, matched by its `CLAUDE_CONFIG_DIR`, which also shows
its 5-hour window. For that account the percentages come from the status data Claude Code passes
in; for the others, and for the current one when Claude Code passes none, from the daemon's last
reading, as long as that window has not reset since. The status line reads two small files (the
config and the state) and never touches the network, so it stays
fast, and it is only as fresh as the daemon's last pass.

Check it from a shell with `echo '{}' | juggler statusline`.

## Troubleshooting

`juggler doctor` checks the CLI, every login, the endpoint, the daemon and Claude Code. When the
MCP tools do not appear, run the server by hand: `juggler mcp --log-level debug` logs to stderr and
answers MCP requests on stdin, so a startup error shows up there. `claude mcp get juggler` (or
`claude plugin list`) shows whether Claude Code started it. Both look at the config directory of
the current shell; put `CLAUDE_CONFIG_DIR=<dir>` in front to check another account.
