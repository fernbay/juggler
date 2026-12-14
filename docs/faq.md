# FAQ

## Using it

**Does juggler sit between Claude Code and Anthropic?**
No. It decides which login a new session starts with, then starts Claude Code with that account's
config directory. It does not proxy, inspect or rewrite any traffic, and once a session runs it is
not involved.

**Can a running session move to another account when it hits a limit?**
No. A session stays on the account it started on. Record the limit with `juggler limited` (or let
your script do it with `juggler classify`), and the next session goes elsewhere. See
[examples/fleet-loop.sh](../examples/fleet-loop.sh).

**How many accounts can it handle?**
As many as you have. Each needs its own Claude Code config directory and login.

**Do my other accounts get my settings, agents and skills?**
`juggler account add` links `CLAUDE.md`, `settings.json`, `agents`, `commands`, `skills` and
`plugins` from `~/.claude` into the new directory, so they are shared; the directories and
`settings.json` are created in `~/.claude` first when missing, so later installs reach every
account. Change the list with `--share`. Logins, history and `.claude.json` stay separate per
account, and `--share` refuses dot files such as `.credentials.json`.

**Why does an account show as unknown?**
juggler has no fresh reading for it: the daemon is not running, the last probe failed, or the
reading is older than `daemon.stale_after`. Run `juggler doctor`. Unknown accounts still take an
average share, so routing keeps working. The exception is an account whose last reading showed a
window full with its reset still ahead: it stays closed until that reset, however old the reading is.

**Why does a nearly full account get more sessions than an empty one?**
Because its week resets sooner. The share follows what an account can still spend per hour before
its reset, so allowance that would otherwise be lost is used first. [routing.md](routing.md) has
worked examples. If you prefer to fill one plan before the next, use `strategy = "ordered"`.

**How do I keep part of a week free for interactive work?**
Lower `max_weekly_pct` for that account, for example to 80. juggler then treats 80% as full.

**Does it work with API keys?**
It routes between subscription logins that report usage windows: Claude plans in Claude Code,
ChatGPT plans in Codex and Google plans in agy. API keys are billed per token and have no weekly
window to balance; `juggler run` removes `ANTHROPIC_API_KEY` from a Claude Code session so the
account's login is used.

**How do I add a second Codex or agy subscription?**
`juggler account add <name> --provider codex` creates `~/.codex-<name>` and prints
`CODEX_HOME=~/.codex-<name> codex login` to sign in with. agy keeps its login under the home
directory, so `--provider agy` creates `~/.agy-<name>` as a second home, and sessions on that
account run with `HOME` set to it. Use `--dir default` for the login each CLI uses on its own.

**What do the exit codes mean?**
0 success, 1 an error (with one sentence saying what), 2 a usage error, 3 no account is open.
`run` exits with its command's code once the command has started; 1, 2 and 3 are juggler's own only
when it starts nothing. A script that must tell the two apart can run `juggler pick` first, or
check `JUGGLER_ACCOUNT` inside the command, as [examples/fleet-loop.sh](../examples/fleet-loop.sh)
does.

## Platforms

**Which platforms are supported?**
Linux and macOS, x64 and arm64, through npm (Node 22.19 or newer) or a standalone binary. Windows
is not supported natively. Under WSL juggler behaves as on Linux; `juggler service install` needs
systemd enabled in WSL.

**Does it work on macOS with several accounts?**
Yes. Claude Code on macOS keeps logins in the Keychain, one item per config directory, and juggler
reads the item for each account's directory with the `security` command (a `.credentials.json` in
the directory, if there is one, comes first). The first read may make macOS ask whether `security`
may use the item; choose "Always Allow" so the daemon can read it unattended. `juggler doctor` says
"none in the macOS Keychain" for an account whose sign-in has not finished.

**Do I need the daemon?**
For good decisions, yes. Without it readings go stale and every account counts as unknown. You can
run `juggler tick` from your own scheduler instead of `juggler service install`.

**How do I update?**
Update the package the way you installed it (`npm install -g @fernbay/juggler@latest`,
`pnpm add -g`, `bun add -g`, or download the binary again), then `juggler skill install` if you use
the skill. Then run
`juggler service install`: the daemon keeps running the old version until it restarts, and the
service file holds the absolute paths of the Node and the juggler it was installed with. Run it
again after switching Node versions with nvm, fnm or another version manager, too. Do not install
the service from `npx` or `bunx`: their caches are pruned, so `service install` refuses.

## Privacy and safety

**What leaves my machine?**
One HTTPS request per account per interval: `GET https://api.anthropic.com/api/oauth/usage` with
that account's access token. Nothing else. There is no telemetry. Keepalive sessions, when enabled,
are ordinary `claude -p` runs that Claude Code sends itself.

**Where is my token stored?**
juggler does not store it. It reads the token from Claude Code's own credentials file (or, on
macOS, Claude Code's Keychain item for that account), keeps it in memory as a redacted value, and puts it only in
the `Authorization` header of the usage request. It never refreshes or rewrites credentials.

**What is keepalive and what does it cost?**
An access token that expires while an account sits unused can leave that account signed out.
Shortly before that happens, the daemon starts a one-line session (`Reply OK.`, Haiku by default)
on that account, which makes Claude Code refresh the token. It counts against that account like
any small session. Turn it off with `[keepalive] enabled = false`.

**The usage sources are undocumented or experimental. What happens when one changes?**
Probes start failing, that provider's accounts show as unknown, and juggler routes on shares set by
your weights plus your markers. `juggler doctor` reports the failure. Ceilings mean nothing until juggler is
updated to the new format; please open an issue with the (token-free) error.

**Is this allowed?**
juggler does not raise a limit, share a login or carry anyone else's traffic. Every session runs
under one of your own logins and counts against that account. Use it only with subscriptions you
own, and within the provider's terms for them; whether those terms fit your use is for you to
check. juggler is unofficial and not affiliated with or endorsed by Anthropic, OpenAI or Google.

## Removing it

```sh
juggler service uninstall
claude mcp remove juggler                   # if you added the MCP server
rm -r ~/.claude/skills/juggler              # if you used juggler skill install
npm uninstall -g @fernbay/juggler          # or the manager you installed it with
rm -r ~/.config/juggler ~/.local/state/juggler
```

Account directories you created with `juggler account add` are ordinary Claude Code config
directories, Codex homes or agy homes; delete them yourself if you no longer want those logins.
