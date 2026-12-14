import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, Predicate, type Scope } from "effect"
import { McpProtocol, McpTest } from "effect/ai"
import { TestClock } from "effect/testing"
import {
  Account,
  Ceilings,
  DEFAULT_DIR,
  JugglerConfig,
  JugglerEvent,
  Marker,
  ModelRule,
  ProbeFailed,
  StateFile,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { CredentialsError } from "#domain/Errors.ts"
import { HOUR, stamp } from "#domain/Format.ts"
import { registrations } from "#mcp/McpServer.ts"
import * as ConfigFile from "#services/ConfigFile.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"

const NOW = 1_800_000_000_000

const account = (name: string, dir: string) =>
  new Account({ name, dir, weight: 1, enabled: true, ceilings: Ceilings.defaults })

const usage = (weeklyPct: number, models: Usage["models"] = {}) =>
  new Usage({
    at: NOW - 60_000,
    session: new UsageWindow({ pct: 10, resetsAt: NOW + HOUR }),
    weekly: new UsageWindow({ pct: weeklyPct, resetsAt: NOW + 50 * HOUR }),
    models,
    locked: false,
  })

const baseConfig = (home: string) =>
  ConfigFile.initial(`${home}/config.toml`, [account("work", DEFAULT_DIR), account("personal", `${home}/p`)])

const setup = Effect.fn(function* (options: {
  readonly config?: (config: JugglerConfig) => JugglerConfig
  readonly state?: StateFile
  readonly events?: ReadonlyArray<JugglerEvent>
  readonly markers?: ReadonlyArray<Marker>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-mcp-" })
  const config = (options.config ?? ((c) => c))(baseConfig(home))
  const paths = Layer.succeed(
    Paths,
    Paths.of({
      home,
      configFile: config.path,
      stateDir: path.join(home, "state"),
      claudeHome: path.join(home, ".claude"),
    }),
  )
  const configs = Layer.succeed(
    ConfigStore,
    ConfigStore.of({
      exists: Effect.succeed(true),
      load: Effect.succeed(config),
      save: () => Effect.die("read-only tools must not save"),
      locked: (change) => change,
      initial: () => config,
    }),
  )
  const credentials = Layer.succeed(
    Credentials,
    Credentials.of({
      exists: () => Effect.succeed(true),
      read: (a) =>
        Effect.fail(new CredentialsError({ account: a.name, reason: "missing", message: "not in tests" })),
    }),
  )
  const store = StateStore.layer.pipe(Layer.provide(paths))
  const seed = Effect.gen(function* () {
    const state = yield* StateStore
    if (options.state !== undefined) {
      const next = options.state
      yield* state.update(() => next)
    }
    yield* Effect.forEach(options.events ?? [], state.appendEvent)
    yield* Effect.forEach(options.markers ?? [], state.setMarker)
  })
  yield* seed.pipe(Effect.provide(store))
  yield* TestClock.setTime(NOW)
  return yield* McpTest.makeClient(
    registrations.pipe(Layer.provide(Layer.mergeAll(configs, credentials, store))),
    { protocols: [McpProtocol.v2025_11_25] },
  )
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const structured = (result: { readonly structuredContent?: unknown }): any => result.structuredContent

const text = (result: { readonly content: ReadonlyArray<unknown> }): string =>
  result.content
    .map((part) => (Predicate.hasProperty(part, "text") && Predicate.isString(part.text) ? part.text : ""))
    .join("")

const state = (readings: StateFile["readings"], tickedAt: number | null = NOW - 120_000) =>
  new StateFile({ ...StateFile.empty, tickedAt, readings })

describe("McpServer", () => {
  it.effect("lists three read-only tools", () =>
    run(
      Effect.gen(function* () {
        const client = yield* setup({})
        const { tools } = yield* client.listTools()
        assert.deepStrictEqual(tools.map((tool) => tool.name).toSorted(), [
          "juggler_events",
          "juggler_pick",
          "juggler_status",
        ])
        for (const tool of tools) {
          assert.isTrue(tool.annotations?.readOnlyHint)
          assert.isFalse(tool.annotations?.destructiveHint)
        }
      }),
    ),
  )

  it.effect("juggler_status reports windows, shares, reasons and the daemon age", () =>
    run(
      Effect.gen(function* () {
        const client = yield* setup({
          state: state({
            work: usage(40, { opus: new UsageWindow({ pct: 30, resetsAt: NOW + 50 * HOUR }) }),
            personal: usage(100),
          }),
        })
        const result = yield* client.callTool({ name: "juggler_status", arguments: {} })
        assert.isFalse(result.isError)
        const status = structured(result)
        assert.strictEqual(status.daemonAgeSeconds, 120)
        const [work, personal] = status.accounts
        assert.deepInclude(work, { name: "work", open: true, unknown: false, share: 100, probeFailure: null })
        assert.strictEqual(work.weekly.pct, 40)
        assert.strictEqual(work.models.opus.pct, 30)
        assert.deepInclude(personal, { name: "personal", open: false, share: 0 })
        assert.match(personal.why, /weekly at 100%/)
      }),
    ),
  )

  it.effect("juggler_status names a limit on one model family, which its verdict does not cover", () =>
    run(
      Effect.gen(function* () {
        const marker = (family: string, until: number) =>
          new Marker({
            account: "work",
            family,
            setAt: NOW - HOUR,
            until,
            statedReset: null,
            reason: "limit",
          })
        const client = yield* setup({
          state: state({ work: usage(10), personal: usage(10) }),
          markers: [marker("opus", NOW + HOUR), marker("sonnet", NOW - 1)],
        })
        const [work] = structured(yield* client.callTool({ name: "juggler_status", arguments: {} })).accounts
        assert.isTrue(work.open)
        assert.match(work.why, new RegExp(`^open, .*; opus limited until ${stamp(NOW + HOUR)}$`))
        assert.deepStrictEqual(
          work.markers.map((m: Marker) => m.family),
          ["opus"],
        )
      }),
    ),
  )

  it.effect("juggler_status treats a failed probe as unknown and has no age before the first tick", () =>
    run(
      Effect.gen(function* () {
        const failed = new ProbeFailed({ at: NOW - 60_000, reason: "unauthorized", detail: "http 401" })
        const client = yield* setup({ state: state({ work: usage(40), personal: failed }, null) })
        const status = structured(yield* client.callTool({ name: "juggler_status", arguments: {} }))
        assert.isNull(status.daemonAgeSeconds)
        assert.deepInclude(status.accounts[1], { unknown: true, probeFailure: "unauthorized" })
      }),
    ),
  )

  it.effect("juggler_pick returns the routing decision for a model", () =>
    run(
      Effect.gen(function* () {
        const client = yield* setup({ state: state({ work: usage(90), personal: usage(20) }) })
        const result = yield* client.callTool({ name: "juggler_pick", arguments: { model: "opus" } })
        assert.isFalse(result.isError)
        assert.deepInclude(structured(result), { account: "personal", family: "opus", fellBack: false })
      }),
    ),
  )

  it.effect("juggler_pick explains every account when nothing is open", () =>
    run(
      Effect.gen(function* () {
        const client = yield* setup({
          config: (c) =>
            new JugglerConfig({ ...c, models: { haiku: new ModelRule({ maxPct: null, deny: true }) } }),
          state: state({ work: usage(100), personal: usage(100) }),
        })
        const closed = yield* client.callTool({ name: "juggler_pick", arguments: { client: "ci" } })
        assert.isTrue(closed.isError)
        assert.match(text(closed), /no account is open for any model/)
        assert.match(text(closed), /work: weekly at 100%/)
        assert.match(text(closed), /personal: weekly at 100%/)

        const denied = yield* client.callTool({ name: "juggler_pick", arguments: { model: "haiku" } })
        assert.isTrue(denied.isError)
        assert.match(text(denied), /haiku is denied by config/)
      }),
    ),
  )

  it.effect("juggler_events returns the most recent events, oldest first", () =>
    run(
      Effect.gen(function* () {
        const events = [1, 2, 3].map(
          (n) => new JugglerEvent({ at: NOW - n, level: "info", account: null, message: `event ${n}` }),
        )
        const client = yield* setup({ events })
        const two = structured(yield* client.callTool({ name: "juggler_events", arguments: { limit: 2 } }))
        assert.deepStrictEqual(
          two.events.map((e: JugglerEvent) => e.message),
          ["event 2", "event 3"],
        )
        const all = structured(yield* client.callTool({ name: "juggler_events", arguments: {} }))
        assert.strictEqual(all.events.length, 3)
      }),
    ),
  )

  it.effect("juggler_events rejects an out-of-range limit", () =>
    run(
      Effect.gen(function* () {
        const client = yield* setup({})
        const result = yield* client.callTool({ name: "juggler_events", arguments: { limit: 0 } })
        assert.isTrue(result.isError)
        assert.match(text(result), /between 1 and 500/)
      }),
    ),
  )
})
