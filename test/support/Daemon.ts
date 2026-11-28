import { NodeServices } from "@effect/platform-node"
import { Clock, Context, type Duration, Effect, FileSystem, Layer, Path, Redacted, type Scope } from "effect"
import { TestClock } from "effect/testing"
import { Account, Ceilings, JugglerConfig, Marker, type Reading, Usage, UsageWindow } from "#domain/Domain.ts"
import { ConfigError, CredentialsError } from "#domain/Errors.ts"
import { DAY, HOUR } from "#domain/Format.ts"
import { Alerts } from "#services/Alerts.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials, type OAuthToken } from "#services/Credentials.ts"
import { Daemon } from "#services/Daemon.ts"
import { Keepalive, type KeepaliveInput } from "#services/Keepalive.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

export const account = (name: string, enabled = true) =>
  new Account({ name, dir: `/accounts/${name}`, weight: 1, enabled, ceilings: Ceilings.defaults })

export const makeConfig = (accounts: ReadonlyArray<Account>, command: string | null) =>
  new JugglerConfig({
    path: "/unused/config.toml",
    accounts,
    strategy: "balance",
    fallbackModel: null,
    pins: {},
    models: {},
    defaults: Ceilings.defaults,
    interval: 60,
    staleAfter: 1800,
    keepalive: { enabled: true, model: "haiku", claude: "claude" },
    alerts: { nearFullPct: 90, command },
  })

export const usage = (at: number, weekly: number, models: Record<string, number> = {}) =>
  new Usage({
    at,
    session: new UsageWindow({ pct: 10, resetsAt: at + 2 * HOUR }),
    weekly: new UsageWindow({ pct: weekly, resetsAt: at + 3 * DAY }),
    models: Object.fromEntries(
      Object.entries(models).map(([family, pct]) => [
        family,
        new UsageWindow({ pct, resetsAt: at + 3 * DAY }),
      ]),
    ),
    locked: false,
  })

export const token = (refreshExpiresAt: number | null = null): OAuthToken => ({
  accessToken: Redacted.make("fake-access-token"),
  expiresAt: 8 * HOUR,
  refreshExpiresAt,
  subscription: "max",
})

export const marker = (fields: Partial<Marker> & { readonly setAt: number; readonly until: number }) =>
  new Marker({ account: "work", family: null, statedReset: null, reason: "limit reached", ...fields })

interface World {
  config: JugglerConfig | null
  respond: (name: string, now: number) => Reading
  tokens: Record<string, OAuthToken>
  readonly probes: Array<string>
  readonly keepalives: Array<KeepaliveInput>
  // Runs once, right after the next read of the markers.
  afterMarkersRead: Effect.Effect<void> | null
}

export const setup = Effect.fnUntraced(function* (
  accounts: ReadonlyArray<Account>,
  command: string | null = null,
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-daemon-" })
  const stateDir = path.join(home, "state")
  yield* fs.makeDirectory(stateDir, { recursive: true })
  const config = makeConfig(accounts, command)
  const world: World = {
    config,
    respond: (_, now) => usage(now, 40),
    tokens: Object.fromEntries(accounts.map((a) => [a.name, token()])),
    probes: [],
    keepalives: [],
    afterMarkersRead: null,
  }

  const stubs = Layer.mergeAll(
    Layer.succeed(Paths, {
      home,
      configFile: path.join(home, "config.toml"),
      stateDir,
      claudeHome: path.join(home, ".claude"),
    }),
    Layer.succeed(
      ConfigStore,
      ConfigStore.of({
        exists: Effect.succeed(true),
        load: Effect.suspend(() =>
          world.config === null
            ? Effect.fail(new ConfigError({ path: "config.toml", message: "broken on purpose" }))
            : Effect.succeed(world.config),
        ),
        save: () => Effect.die("unused"),
        locked: (change) => change,
        initial: () => config,
      }),
    ),
    Layer.succeed(
      Credentials,
      Credentials.of({
        read: (a) => {
          const found = world.tokens[a.name]
          return found
            ? Effect.succeed(found)
            : Effect.fail(new CredentialsError({ account: a.name, reason: "missing", message: "no login" }))
        },
        exists: (a) => Effect.sync(() => a.name in world.tokens),
      }),
    ),
    Layer.succeed(
      UsageApi,
      UsageApi.of({
        probe: (a) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            world.probes.push(a.name)
            return world.respond(a.name, now)
          }),
      }),
    ),
    Layer.succeed(
      Keepalive,
      Keepalive.of({ maintain: (input) => Effect.sync(() => void world.keepalives.push(input)) }),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer))

  const hooked = Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const inner = yield* StateStore
      return StateStore.of({
        ...inner,
        markers: Effect.tap(inner.markers, () =>
          Effect.suspend(() => {
            const hook = world.afterMarkersRead
            world.afterMarkersRead = null
            return hook ?? Effect.void
          }),
        ),
      })
    }),
  ).pipe(Layer.provide(StateStore.layer))

  const layer = Daemon.layer.pipe(
    Layer.provideMerge(Alerts.layer),
    Layer.provideMerge(hooked),
    Layer.provideMerge(stubs),
  )
  const context = yield* Layer.build(layer)
  return {
    daemon: Context.get(context, Daemon),
    store: Context.get(context, StateStore),
    world,
    fs,
    path,
    home,
    stateDir,
  }
})

export const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.provide(NodeServices.layer))

export const messages = (events: ReadonlyArray<{ readonly message: string }>) =>
  events.map((event) => event.message)

// Waits for real child processes and file writes; the TestClock does not move.
export const eventually = Effect.fnUntraced(function* <E, R>(condition: Effect.Effect<boolean, E, R>) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (yield* condition) return
    yield* TestClock.withLive(Effect.sleep("20 millis"))
  }
  return yield* Effect.die(new Error("condition not met within 5 s"))
})

// The daemon registers its next sleep only after the real file writes of the current tick, so one
// adjust can run before there is a sleep to wake. Advancing in steps until the condition holds cannot.
export const advanceUntil = Effect.fnUntraced(function* <E, R>(
  step: Duration.Input,
  condition: Effect.Effect<boolean, E, R>,
) {
  for (let attempt = 0; attempt < 250; attempt++) {
    if (yield* condition) return
    yield* TestClock.adjust(step)
    yield* TestClock.withLive(Effect.sleep("20 millis"))
  }
  return yield* Effect.die(new Error("condition not met after 250 steps"))
})
