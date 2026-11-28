# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub: open the repository's **Security** tab
and choose **Report a vulnerability**
([GitHub's guide](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)).
Do not open a public issue, and never include a real token in a report; a fake one shows the
problem just as well.

You can expect an acknowledgement within a week. We will agree a disclosure date with you, fix the
issue in the latest release, and credit you in the advisory unless you prefer otherwise.

## Supported versions

Only the latest release gets security fixes while juggler is below 1.0.

## Scope

juggler handles OAuth access tokens for your Claude accounts, so token handling is the heart of
this policy. In scope:

- a token, or part of one, reaching anything other than the `Authorization` header of the usage
  request: output, logs, events, state files, error messages, the MCP server or the status line;
- the usage request going to a host other than the configured `https:` or loopback `http:` URL,
  or being sent over plain HTTP to a non-loopback host;
- juggler writing, refreshing or corrupting a credentials file, or reading credentials of an
  account it was not configured for;
- state or config files created with permissions that let other local users read them;
- `juggler run` passing `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` or
  another login override to the child, or running a different account than the one it reported;
- an MCP tool that changes configuration or starts a process;
- command injection through config values, account names, client names or session logs.

Out of scope: Claude Code itself, Anthropic's services and the behaviour of the undocumented usage
endpoint, the `alerts.command` you configure (it runs as you, by design), and anything that needs
an attacker who can already write to your home directory.
