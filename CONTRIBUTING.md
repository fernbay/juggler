# Contributing

Thanks for helping. Bug reports, fixes and small focused features are all welcome. For anything
larger, open an issue first so we can agree on the shape before you write it.

## Setup

You need Node 22.19 or newer and [Vite+](https://viteplus.dev/) (`vp`), which installs the pnpm
pinned in `package.json`. `vp install` also enables a pre-commit hook that checks staged files:

```sh
curl -fsSL https://vite.plus | bash
git clone https://github.com/rollhome/juggler
cd juggler
vp install
```

Run the CLI from the sources, without building:

```sh
vpx src/bin.ts --help
```

Use a scratch home while you try things, so nothing touches your real Claude Code setup:

```sh
scratch="$(mktemp -d)"
export HOME="$scratch" JUGGLER_CONFIG="$scratch/config.toml" JUGGLER_STATE_DIR="$scratch/state"
```

Read [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) before changing behaviour, and
[AGENTS.md](AGENTS.md) for the repository rules (it is written for coding agents, but it is the
shortest summary for people too).

## Checks

All of these run in CI and must pass:

```sh
vp check          # format and lint
vp run typecheck  # TypeScript
vp test run       # tests
vp pack           # the npm bundle
scripts/smoke.sh node dist/juggler.js
```

`vp check --fix` formats and applies safe lint fixes. `vp test run test/Router.test.ts` runs one
file. For the standalone binary, `vp run compile` (needs Bun) then `scripts/smoke.sh dist/bin/juggler`.
`scripts/smoke.sh` runs a built juggler in a throwaway `HOME` against a local usage stub.

The marketplace serves the plugin from `main`, so a skill change must work with the released CLI.
Try it from your checkout with `claude --plugin-dir plugin`.

Tests never touch a real `~/.claude`, real tokens or the real usage endpoint. Use a temporary
`HOME`, fake `.credentials.json` files, and a stub HTTP layer or `JUGGLER_USAGE_URL` pointing at a
local server. Time-based behaviour is tested with `TestClock`, never with real sleeps.

## Changes

- Keep a pull request to one change. Refactors go in their own pull request.
- A behaviour change updates the docs that describe it (`docs/ARCHITECTURE.md`,
  `docs/configuration.md`, `docs/routing.md`, `README.md`) in the same pull request.
- A new config key needs the schema, the renderer, `docs/configuration.md` and a round-trip test.
- `--json` output is a versioned envelope. Adding a field is fine; renaming or removing one is a
  breaking change and needs an issue first.
- User-facing changes get a line in [CHANGELOG.md](CHANGELOG.md) under **Unreleased**.

## Commits

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/):

```
fix(router): treat a missing weekly reset as one hour away
feat(cli): add --since to events
docs: explain markers with an example
```

Common types are `feat`, `fix`, `docs`, `test`, `refactor`, `build`, `ci` and `chore`. Write the
subject in the imperative and keep it under about 72 characters; explain the why in the body.

## AI-assisted contributions

They are welcome, on the same terms as any other contribution, and they must say so:

- Every commit written with an AI assistant carries a trailer naming it, for example
  `Co-authored-by: Claude <noreply@anthropic.com>`.
- The pull request description says which parts were AI-assisted and how you verified them. The
  pull request template has a checkbox for this.
- You are the author: you have read every line, run the checks above, and can explain the change.

## Security

Do not open a public issue for a security problem. See [SECURITY.md](SECURITY.md).

## Conduct

This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
