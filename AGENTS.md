# juggler

juggler routes coding-agent sessions (Claude Code, Codex, Antigravity) across several subscriptions by live usage: a CLI, a background daemon, an MCP server, a Claude Code skill and a status line, all in one TypeScript package built on Effect 4.

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing behaviour. It is the source of truth for routing rules, file layout and service boundaries.

## Context by Task

Bare directory names such as `routing/` are under `src/`.

- **Routing decisions** (`routing/`) are pure. Change the rules and the Routing section of `docs/ARCHITECTURE.md` together, with table tests.
- **The usage sources** (the Claude endpoint, `codex app-server`, `agy usage --json`) are undocumented or experimental. Keep their parsing defensive and keep `test/fixtures/` true to what they return.
- **The config file**: a new key needs the schema, the renderer, `docs/configuration.md` and a round-trip test.
- **Daemon, keepalive and markers** (`services/`): time-based behaviour is tested with `TestClock`, never with real sleeps.
- **CLI commands and output** (`cli/`): stdout is data, stderr is progress and notices; `--json` output is a versioned envelope that must not break.
- **Claude Code integration**: `mcp/`, `statusline/`, `skills/juggler/SKILL.md`.
- **Effect API questions**: `node_modules/effect/AGENTS.md` and `node_modules/effect/ai-docs/src/`. The installed version is authoritative.

## Repository Constraints

- Everything that touches files, the network, processes or the clock is an Effect service with a `layer`. Pure logic stays pure: no services in `routing/` or `limits/`.
- Import project files through the `#` alias (`#domain/Errors.ts`, `#services/StateStore.ts`, `#package.json`), never a relative path. The alias is Node subpath imports in `package.json`, so Node, Bun, TypeScript and Vite+ resolve it without a build step; `vp lint` rejects relative imports.
- Validate every external input with `Schema`. No hand-written type guards; use `Predicate`.
- Use `DateTime` and `Clock`, never `Date.now()` or `new Date()`.
- Tokens are `Redacted` from the moment they are read. Never log, print, store or send them anywhere except the usage endpoint. No email, account id or organisation id may appear in output, events or state files.
- The usage URL may only be `https:` or loopback `http:`.
- Comments only where the code cannot say it: a non-obvious constraint, a protocol quirk, a reason something must stay as it is. No narration, no restated names.
- Keep changes scoped to the task.

## Checks and Tests

| Change            | Validation                                                 |
| ----------------- | ---------------------------------------------------------- |
| Any code          | `vp check`, `vp run typecheck`, `vp test run`              |
| Packaging         | `vp pack`, then `scripts/smoke.sh node dist/juggler.js`    |
| Standalone binary | `vp run compile`, then `scripts/smoke.sh dist/bin/juggler` |
| Documentation     | Verify every command and path it names                     |

Tests never touch the real `~/.claude`, real tokens or the real endpoint: use a temporary `HOME`, fake `.credentials.json` files and a stub HTTP layer or `JUGGLER_USAGE_URL` pointing at a local server.

## Pull Requests

AI-assisted contributions are welcome. They must say so:

- Every commit written with an AI assistant carries a trailer naming it, for example `Co-authored-by: Claude <noreply@anthropic.com>`.
- The PR description says which parts were AI-assisted and how you verified them.
- You are the author: you have read every line, run the checks above, and can explain the change.

Small, focused PRs are easiest to review. See [CONTRIBUTING.md](CONTRIBUTING.md).
