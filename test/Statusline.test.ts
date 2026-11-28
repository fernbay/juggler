import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer, Path, type Scope, Stdio, Stream } from "effect"
import { TestClock } from "effect/testing"
import { StateFile, Usage, UsageWindow } from "#domain/Domain.ts"
import { HOUR } from "#domain/Format.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"
import { line, parseLive } from "#statusline/Statusline.ts"

const config = `
[[accounts]]
name = "work"
dir = "default"

[[accounts]]
name = "personal"
dir = "~/.claude-personal"

[[accounts]]
name = "spare"
dir = "~/.claude-spare"

[[accounts]]
name = "old"
dir = "~/.claude-old"
enabled = false
`

const usage = (weekly: number, session: UsageWindow | null = null) =>
  new Usage({
    at: 1,
    session,
    weekly: new UsageWindow({ pct: weekly, resetsAt: null }),
    models: {},
    locked: false,
  })

const claudeStatus = (fiveHour: number, sevenDay: number) =>
  JSON.stringify({
    session_id: "s",
    model: { id: "claude-opus-5-5", display_name: "Opus" },
    rate_limits: {
      five_hour: { used_percentage: fiveHour, resets_at: 1 },
      seven_day: { used_percentage: sevenDay, resets_at: 2 },
    },
  })

interface Case {
  readonly stdin: string | null
  readonly claudeConfigDir?: (home: string) => string
  readonly writeConfig?: boolean
  readonly readings?: StateFile["readings"]
}

const statusline = Effect.fn(function* (options: Case) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-statusline-" })
  const configFile = path.join(home, "juggler", "config.toml")
  const stateDir = path.join(home, "state")
  const env: Record<string, string> = { HOME: home, JUGGLER_CONFIG: configFile, JUGGLER_STATE_DIR: stateDir }
  if (options.claudeConfigDir !== undefined) env.CLAUDE_CONFIG_DIR = options.claudeConfigDir(home)

  if (options.writeConfig !== false) {
    yield* fs.makeDirectory(path.dirname(configFile), { recursive: true })
    yield* fs.writeFileString(configFile, config)
  }
  const paths = Paths.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))
  const services = Layer.mergeAll(ConfigStore.layer, StateStore.layer).pipe(Layer.provideMerge(paths))
  const stdio = Stdio.layerTest({
    stdin: options.stdin === null ? Stream.empty : Stream.make(new TextEncoder().encode(options.stdin)),
    stdinIsTerminal: Effect.succeed(options.stdin === null),
  })

  return yield* Effect.gen(function* () {
    const store = yield* StateStore
    yield* store.update(
      () =>
        new StateFile({
          ...StateFile.empty,
          readings: options.readings ?? { work: usage(40.4), personal: usage(37) },
        }),
    )
    return yield* line
  }).pipe(
    Effect.provide(Layer.mergeAll(services, stdio)),
    Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
  )
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("Statusline", () => {
  it.effect("marks the default account and prefers the session's own numbers", () =>
    run(
      Effect.gen(function* () {
        const text = yield* statusline({ stdin: claudeStatus(15.2, 72.4) })
        assert.strictEqual(text, "juggler work* 72% wk 15% 5h  personal 37% wk  spare ?")
      }),
    ),
  )

  it.effect("matches CLAUDE_CONFIG_DIR to an account, ignoring a trailing slash", () =>
    run(
      Effect.gen(function* () {
        const text = yield* statusline({
          stdin: claudeStatus(5, 50),
          claudeConfigDir: (home) => `${home}/.claude-personal/`,
        })
        assert.strictEqual(text, "juggler work 40% wk  personal* 50% wk 5% 5h  spare ?")
      }),
    ),
  )

  it.effect("treats CLAUDE_CONFIG_DIR=~/.claude as the default account", () =>
    run(
      Effect.gen(function* () {
        const text = yield* statusline({
          stdin: claudeStatus(1, 2),
          claudeConfigDir: (home) => `${home}/.claude`,
        })
        assert.match(text, /^juggler work\* 2% wk 1% 5h /)
      }),
    ),
  )

  it.effect("marks nothing for an unknown directory and ignores its numbers", () =>
    run(
      Effect.gen(function* () {
        const text = yield* statusline({ stdin: claudeStatus(1, 99), claudeConfigDir: () => "/elsewhere" })
        assert.strictEqual(text, "juggler work 40% wk  personal 37% wk  spare ?")
      }),
    ),
  )

  it.effect("falls back to state.json when stdin is a terminal or not JSON", () =>
    run(
      Effect.gen(function* () {
        const expected = "juggler work* 40% wk  personal 37% wk  spare ?"
        assert.strictEqual(yield* statusline({ stdin: null }), expected)
        assert.strictEqual(yield* statusline({ stdin: "{ not json" }), expected)
      }),
    ),
  )

  it.effect("shows the current account's stored 5-hour window until it resets", () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(2 * HOUR)
        const readings = {
          work: usage(40.4, new UsageWindow({ pct: 12, resetsAt: 3 * HOUR })),
          personal: usage(37, new UsageWindow({ pct: 50, resetsAt: 3 * HOUR })),
        }
        assert.strictEqual(
          yield* statusline({ stdin: "{}", readings }),
          "juggler work* 40% wk 12% 5h  personal 37% wk  spare ?",
        )
        yield* TestClock.setTime(3 * HOUR)
        assert.strictEqual(
          yield* statusline({ stdin: "{}", readings }),
          "juggler work* 40% wk  personal 37% wk  spare ?",
        )
      }),
    ),
  )

  it.effect("prints a short notice instead of failing without a config", () =>
    run(
      Effect.gen(function* () {
        assert.strictEqual(yield* statusline({ stdin: null, writeConfig: false }), "juggler: no config")
      }),
    ),
  )
})

describe("parseLive", () => {
  it("reads both windows and tolerates missing or null fields", () => {
    assert.deepStrictEqual(parseLive(claudeStatus(10, 20)), { session: 10, weekly: 20 })
    assert.deepStrictEqual(parseLive(JSON.stringify({ rate_limits: null })), { session: null, weekly: null })
    assert.deepStrictEqual(
      parseLive(JSON.stringify({ rate_limits: { seven_day: { used_percentage: 3 } } })),
      {
        session: null,
        weekly: 3,
      },
    )
    assert.deepStrictEqual(parseLive(""), { session: null, weekly: null })
  })
})
