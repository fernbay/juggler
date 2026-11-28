# Set up juggler

These are instructions for Claude Code. A user who wants juggler set up opens a Claude Code session
and says: "Read https://raw.githubusercontent.com/Rollhome/juggler/main/SETUP.md and set up juggler
for me." Claude, follow the steps below in order. Run
each step's verification command and read its output before you move on. If a verification fails,
stop, tell the user what failed and what you think the cause is, and fix it before continuing.

## Ground rules

- Never open, print, copy, search or upload any `.credentials.json` file, and never query the
  macOS Keychain. juggler reads logins itself; you never need to see one. If a command's output
  ever contains something that looks like a token, do not repeat it.
- Never sign in on the user's behalf. Signing in to a Claude account happens in a browser and must
  be done by the user, in a terminal of their own. Give them the exact command and wait.
- Do not overwrite existing configuration. Use `juggler init --force` only if the user asks for it.
  When you change `~/.claude/settings.json`, merge the one key you add and show the user the
  change.
- Do not install anything with `sudo`.
- Tell the user, in one sentence each, what you are about to do before steps 2, 4, 6 and 7.

## 1. Check the platform

```sh
uname -sm
claude --version
node --version
```

- juggler runs on Linux (`Linux x86_64`, `Linux aarch64`) and macOS (`Darwin x86_64`,
  `Darwin arm64`). On anything else, stop and tell the user it is not supported.
- `claude --version` must print a version. If it does not, Claude Code is not on `PATH` for this
  shell; stop and say so.
- Node 22.19 or newer is needed for the npm, pnpm and bun installs below. Without it, use the
  standalone binary.

Note which package managers exist: `command -v pnpm npm bun`.

## 2. Install juggler

If `command -v juggler` already prints a path, skip to the verification. Otherwise pick the first
option that fits and tell the user which one you chose. Do not set juggler up through `npx` or
`bunx`: the service and the plugin need a `juggler` that stays installed.

**A. From npm**, with whichever manager the user already uses:

```sh
pnpm add -g @rollhome/juggler     # or
npm install -g @rollhome/juggler  # or
bun add -g @rollhome/juggler
```

If a global install fails with a permissions error, do not retry with `sudo`. Tell the user that
their global prefix is not writable and offer the standalone binary instead.

**B. The standalone binary** (no Node needed). Map `uname -s` to `linux` or `darwin` and
`uname -m` to `x64` (`x86_64`) or `arm64` (`aarch64`, `arm64`), then:

```sh
target=linux-x64   # the value you mapped
mkdir -p ~/.local/bin
cd "$(mktemp -d)"
curl -fsSLO "https://github.com/Rollhome/juggler/releases/latest/download/juggler-$target"
curl -fsSLO "https://github.com/Rollhome/juggler/releases/latest/download/SHA256SUMS"
grep " juggler-$target\$" SHA256SUMS | sha256sum -c -   # on macOS: shasum -a 256 -c -
install -m 0755 "juggler-$target" ~/.local/bin/juggler
```

The checksum line must print `OK`; if it does not, delete the download and stop. With the GitHub
CLI, `gh attestation verify "juggler-$target" --repo Rollhome/juggler` also checks that the binary
was built by this repository's release workflow. If `~/.local/bin` is not on `PATH`, tell the user
how to add it for their shell.

**C. From a clone of the repository**, if the user is working on juggler itself:

```sh
vp install
vp pack
npm install -g .
```

Verify:

```sh
command -v juggler
juggler --help
```

## 3. Write the config

```sh
juggler init
```

`init` looks for Claude Code config directories that already hold a login (`~/.claude`,
`~/.claude-*` and `~/.claude-accounts/*`) and writes a config with one account for each. If a
config already exists it refuses; that is fine, keep the existing one.

Verify:

```sh
juggler account list
```

Show the user the list and ask whether every Claude subscription they want juggler to use is on
it.

## 4. Add the missing accounts

For each subscription that is not listed, ask the user for a short name for it (letters, digits,
`-` and `_`, for example `personal` or `team-2`), then run:

```sh
juggler account add <name>
```

This creates a Claude Code config directory for the account, links the user's shared Claude Code
files (`CLAUDE.md`, `settings.json`, `agents`, `commands`, `skills`, `plugins`) into it from
`~/.claude`, adds it to the config, and prints the command that signs in to it. Pass
`--dir <path>` only if the user wants the directory somewhere specific. If the subscription to add
is the login in `~/.claude` itself (for example the user signed in there after `juggler init`),
run `juggler account add <name> --dir default` instead.

Give the user that printed step exactly as printed and ask them to follow it **in another
terminal**, signing in with the subscription this account is for. It has this shape:

```
To sign in: run CLAUDE_CONFIG_DIR=<the account's directory> claude in a terminal and type /login
```

Wait until the user says they have signed in, then verify.

Verify:

```sh
juggler account list
juggler doctor
```

Each account must be present, and doctor must report a login for each one. An account without a
login means the sign-in did not finish or was done in a different directory; ask the user to run
the command again.

`probe failed: unauthorized` (doctor `warn`, `token expired ... ago` with a sign-in still left)
means the access token only lapsed while the account sat idle: Claude Code refreshes it at the next
session. That is not a reason to sign in again; it clears after doctor's suggested one-line
session, or once the daemon runs (step 6) with keepalive, which is on unless the config turns it
off. Mention it and continue. `probe failed: signed_out` (doctor `fail`) means the sign-in expired
or the endpoint refused the login itself. juggler routes no sessions to that account until it works
again; ask the user to sign in to it again, then run `juggler status --refresh`.

On macOS, Claude Code keeps logins in the Keychain and juggler reads them from there. macOS may ask
the user to allow `security` to read an item; tell them to choose "Always Allow", and never query
the Keychain yourself.

## 5. Check everything

```sh
juggler doctor
```

doctor checks the config, every account's login and token, the usage endpoint, the daemon and
Claude Code. Before the next step the daemon is expected to be missing, and an idle account's
expired token (a `warn`, see step 4) clears once the daemon runs. Anything else it reports as a
problem, explain to the user and fix before you go on. If the usage endpoint check fails for
every account while the logins are fine, the endpoint may have changed; say so and continue, since
routing still works without readings.

## 6. Start the daemon

```sh
juggler service install
```

On Linux this installs a systemd user unit, on macOS a launchd agent. Both run `juggler daemon`
in the background and start it again at login. Running it again restarts the daemon, which is
how a later update or a switch of Node version takes effect. If it prints a note that the service
runs a Node from a version manager, pass that note on to the user.

Verify:

```sh
juggler service status
juggler status --refresh
```

The service must be running, and `status` must show a reading for each account.

If `service install` fails on Linux because there is no systemd user session (common in containers
and in WSL without systemd), tell the user and offer two options: enable systemd, or run
`juggler daemon` in a terminal or multiplexer they keep open. `contrib/systemd/juggler.service` in
the repository is a template for a unit they manage themselves.

## 7. Connect Claude Code

Ask the user which they prefer, and do exactly one of A or B, not both: both would register the
same MCP server twice.

First find out which accounts share `~/.claude`'s files. `juggler account add` links them, but an
account that `juggler init` found in an existing directory has its own. For each `dir` that
`juggler account list --json` prints other than `default`, compare:

```sh
realpath ~/.claude/settings.json ~/.claude/plugins ~/.claude/skills
realpath <dir>/settings.json <dir>/plugins <dir>/skills
```

An account whose paths resolve to the same files as `~/.claude`'s is **linked**; any other is
**separate**, and each step below says what it needs. Do not replace a separate account's files
with links unless the user asks for it.

**A. The plugin (recommended).** One step for the skill and the MCP server, active for
`~/.claude` and every linked account.

```sh
claude plugin marketplace add Rollhome/juggler
claude plugin install juggler@juggler
```

For each separate account, install it there too:

```sh
CLAUDE_CONFIG_DIR=<dir> claude plugin marketplace add Rollhome/juggler
CLAUDE_CONFIG_DIR=<dir> claude plugin install juggler@juggler
```

Verify, for `~/.claude` and with `CLAUDE_CONFIG_DIR=<dir>` in front for each separate account:

```sh
claude plugin list
```

`juggler@juggler` must be listed and enabled.

**B. The MCP server and the skill separately.**

```sh
claude mcp add --transport stdio --scope user juggler -- juggler mcp
juggler skill install
```

A user-scope MCP server is stored per config directory, so repeat the `claude mcp add` line for
every account in its own directory, with `CLAUDE_CONFIG_DIR=<dir>` in front. The skill is
installed into `~/.claude/skills/juggler`, which linked accounts share. For each separate account,
also run `juggler skill install --dir <dir>/skills/juggler`.

Verify:

```sh
claude mcp get juggler
test -f ~/.claude/skills/juggler/SKILL.md && echo skill installed
```

`claude mcp get` must show the server connected.

The new tools and the skill load in the next Claude Code session, not in this one.

## 8. The status line (optional)

Ask the user whether they want every account's weekly usage in Claude Code's status line. If they
do, read `~/.claude/settings.json`, and the `settings.json` of each separate account from step 7.
If one already has a `statusLine`, show it to the user and ask before replacing it. Otherwise add
this key to each of them, keeping everything else in the file as it was:

```json
{
  "statusLine": { "type": "command", "command": "juggler statusline" }
}
```

Verify:

```sh
echo '{}' | juggler statusline
```

It must print one line starting with `juggler`, for example `juggler work 72% wk  personal 37% wk`.

## 9. Final check

```sh
juggler status
juggler pick
```

`status` must list every account with a fresh reading, and `pick` must name an account. If `pick`
exits with code 3, no account is open; its output says why for each one.

Finish by telling the user, in a few lines:

- the accounts juggler manages and which one it would pick now;
- that `juggler run` starts Claude Code on the best account, and
  `juggler run --model <model> -- claude -p "<prompt>"` does the same for a headless session;
- that ceilings, pins and a fallback model are set in the config file, documented at
  https://github.com/Rollhome/juggler/blob/main/docs/configuration.md (the config file's first line
  links the page for the installed version);
- that after updating juggler, `juggler service install` restarts the daemon on the new version;
- that the usage endpoint juggler reads is undocumented and may change, and that juggler is not
  affiliated with Anthropic.
