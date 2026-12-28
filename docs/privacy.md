# Privacy and safety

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
soon as it has answered. Its keepalive (on by default, see [configuration](configuration.md#keepalive))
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
