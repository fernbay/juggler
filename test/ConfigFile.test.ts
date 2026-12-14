import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { ConfigError } from "#domain/Errors.ts"
import { run, setup } from "#test/support/Config.ts"

const failure = Effect.fnUntraced(function* (text: string) {
  const { configFile, loadText } = yield* setup
  const error = yield* Effect.flip(loadText(text))
  assert.instanceOf(error, ConfigError)
  assert.strictEqual(error.path, configFile)
  return error.message
})

const one = (body: string) => `[[accounts]]\nname = "work"\ndir = "default"\n${body}`

describe("ConfigStore validation", () => {
  it.effect("reports a missing file", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        const error = yield* Effect.flip(store.load)
        assert.strictEqual(error.message, "no config file; run juggler init")
      }),
    ),
  )

  it.effect.each([
    ["invalid TOML", "[routing]\nstrategy = \n", "line 2, column 12: invalid value"],
    ["unknown section", '[routng]\nstrategy = "balance"\n', "routng: unknown key"],
    ["unknown routing key", '[routing]\nstratgy = "balance"\n', "routing.stratgy: unknown key"],
    ["unknown account key", one("wieght = 2\n"), "accounts[0].wieght: unknown key"],
    ["unknown model key", "[models.opus]\nmax = 2\n", "models.opus.max: unknown key"],
    ["unknown limits key", "[limits]\nmax_pct = 2\n", "limits.max_pct: unknown key"],
    ["unknown daemon key", "[daemon]\nintervall = 60\n", "daemon.intervall: unknown key"],
    ["unknown keepalive key", "[keepalive]\nenable = true\n", "keepalive.enable: unknown key"],
    ["unknown alerts key", "[alerts]\ncmd = 'x'\n", "alerts.cmd: unknown key"],
    ["bad strategy", '[routing]\nstrategy = "random"\n', 'routing.strategy: Expected "balance" | "ordered"'],
    ["empty fallback model", '[routing]\nfallback_model = ""\n', "routing.fallback_model: Expected"],
    ["pin to a number", "[routing.pins]\nci = 3\n", "routing.pins.ci: Expected string"],
    [
      "pin to a missing account",
      one('[routing.pins]\nci = "home"\n'),
      'routing.pins.ci: no account is named "home"',
    ],
    [
      "limit above 100",
      "[limits]\nmax_weekly_pct = 120\n",
      "limits.max_weekly_pct: Expected a value between 0 and 100",
    ],
    [
      "negative limit",
      "[limits]\nslow_session_pct = -1\n",
      "limits.slow_session_pct: Expected a value between",
    ],
    [
      "account limit above 100",
      one("max_session_pct = 101\n"),
      "accounts[0].max_session_pct: Expected a value",
    ],
    [
      "model limit above 100",
      "[models.opus]\nmax_pct = 150\n",
      "models.opus.max_pct: Expected a value between",
    ],
    ["model deny not boolean", "[models.opus]\ndeny = 1\n", "models.opus.deny: Expected boolean"],
    [
      "model key not a family",
      "[models.claude-opus]\ndeny = true\n",
      'models.claude-opus: use the family name "opus"',
    ],
    ["model key an alias", "[models.opusplan]\ndeny = true\n", 'models.opusplan: use the family name "opus"'],
    ["model key without letters", "[models.4]\ndeny = true\n", "models.4: is not a model family"],
    [
      "model key needing quotes",
      '[models."opus 4"]\ndeny = true\n',
      'models."opus 4": use the family name "opus"',
    ],
    ["account without a name", '[[accounts]]\ndir = "default"\n', "accounts[0].name: missing"],
    ["account without a dir", '[[accounts]]\nname = "work"\n', "accounts[0].dir: missing"],
    [
      "account name with a space",
      '[[accounts]]\nname = "my work"\ndir = "default"\n',
      "accounts[0].name: Expected",
    ],
    ["zero weight", one("weight = 0\n"), "accounts[0].weight: Expected a value greater than 0"],
    ["enabled not boolean", one('enabled = "yes"\n'), "accounts[0].enabled: Expected boolean"],
    [
      "relative dir",
      '[[accounts]]\nname = "work"\ndir = "claude-work"\n',
      'accounts[0].dir: must be "default" or an absolute path, got "claude-work"',
    ],
    [
      "dir naming ~/.claude",
      '[[accounts]]\nname = "work"\ndir = "~/.claude"\n',
      'accounts[0].dir: write "default" for ~/.claude',
    ],
    [
      "dir naming ~/.codex for codex",
      '[[accounts]]\nname = "gpt"\nprovider = "codex"\ndir = "~/.codex"\n',
      'accounts[0].dir: write "default" for ~/.codex',
    ],
    [
      "dir naming HOME for agy",
      '[[accounts]]\nname = "g"\nprovider = "agy"\ndir = "~"\n',
      'accounts[0].dir: write "default" for ~',
    ],
    [
      "unknown provider",
      '[[accounts]]\nname = "x"\nprovider = "openai"\ndir = "default"\n',
      "accounts[0].provider: Expected",
    ],
    ["unknown command key", "[commands]\ngemini = 'x'\n", "commands.gemini: unknown key"],
    ["empty command", "[commands]\ncodex = ''\n", "commands.codex: Expected"],
    [
      "duplicate dir within a provider",
      '[[accounts]]\nname = "a"\nprovider = "codex"\ndir = "default"\n[[accounts]]\nname = "b"\nprovider = "codex"\ndir = "default"\n',
      'accounts[1].dir: already used by account "a"',
    ],
    [
      "duplicate name",
      `${one("")}[[accounts]]\nname = "work"\ndir = "/srv/b"\n`,
      'accounts[1].name: "work" is used by an earlier account',
    ],
    [
      "duplicate dir",
      '[[accounts]]\nname = "a"\ndir = "/srv/a"\n[[accounts]]\nname = "b"\ndir = "/srv/a/"\n',
      'accounts[1].dir: already used by account "a"',
    ],
    [
      "interval below 30",
      "[daemon]\ninterval = 10\n",
      "daemon.interval: Expected a value greater than or equal to 30",
    ],
    [
      "fractional interval",
      "[daemon]\ninterval = 60.5\nstale_after = 600\n",
      "daemon.interval: Expected an integer",
    ],
    [
      "stale_after below interval",
      "[daemon]\ninterval = 600\nstale_after = 300\n",
      "daemon.stale_after: must be at least",
    ],
    [
      "keepalive enabled not boolean",
      '[keepalive]\nenabled = "yes"\n',
      "keepalive.enabled: Expected boolean",
    ],
    ["empty keepalive model", '[keepalive]\nmodel = ""\n', "keepalive.model: Expected"],
    [
      "alert threshold above 100",
      "[alerts]\nnear_full_pct = 101\n",
      "alerts.near_full_pct: Expected a value between",
    ],
  ] as const)("rejects %s", ([, text, expected]) =>
    run(
      Effect.gen(function* () {
        const message = yield* failure(text)
        assert.include(message, expected)
      }),
    ),
  )

  it.effect("reports every problem in one message", () =>
    run(
      Effect.gen(function* () {
        const message = yield* failure('[routing]\nstratgy = "x"\n[limits]\nmax_weekly_pct = 120\n')
        assert.include(message, "routing.stratgy: unknown key")
        assert.include(message, "limits.max_weekly_pct: Expected a value between 0 and 100")
      }),
    ),
  )
})
