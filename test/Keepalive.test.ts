import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Context, Effect, Exit, FileSystem, Layer, Path, Redacted, Scope } from "effect"
import { TestClock } from "effect/testing"
import {
  Account,
  Ceilings,
  DEFAULT_DIR,
  JugglerConfig,
  KeepaliveAttempt,
  ProbeFailed,
  type Reading,
  type StateFile,
  Usage,
} from "#domain/Domain.ts"
import { HOUR, MINUTE } from "#domain/Format.ts"
import { Alerts } from "#services/Alerts.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import type { OAuthToken } from "#services/Credentials.ts"
import { Keepalive } from "#services/Keepalive.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"

const makeConfig = (accounts: ReadonlyArray<Account>, claude: string) =>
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
    keepalive: { enabled: true, model: "haiku", claude },
    alerts: { nearFullPct: 90, command: null },
  })

const token = (expiresAt: number | null): OAuthToken => ({
  accessToken: Redacted.make("fake-access-token"),
  expiresAt,
  refreshExpiresAt: null,
  subscription: "pro",
})

const ok = (at: number): Reading => new Usage({ at, session: null, weekly: null, models: {}, locked: false })
const refused = (at: number): Reading => new ProbeFailed({ at, reason: "unauthorized", detail: "http 401" })

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-keepalive-test-" })
  const stateDir = path.join(home, "state")
  const out = path.join(home, "out")
  yield* fs.makeDirectory(out)

  const claude = path.join(home, "claude")
  yield* fs.writeFileString(
    claude,
    [
      "#!/bin/sh",
      `{ printf '%s\\n' "$*" "$PWD" "\${CLAUDE_CONFIG_DIR-unset}" "\${CLAUDE_CODE_USE_BEDROCK-unset}"; ls -A; } > '${out}/'"$JUGGLER_ACCOUNT".tmp`,
      `mv '${out}/'"$JUGGLER_ACCOUNT".tmp '${out}/'"$JUGGLER_ACCOUNT"`,
      "",
    ].join("\n"),
  )
  yield* fs.chmod(claude, 0o755)

  const work = new Account({
    name: "work",
    dir: path.join(home, "work"),
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
  })
  const personal = new Account({
    name: "personal",
    dir: DEFAULT_DIR,
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
  })
  const config = makeConfig([work, personal], claude)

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
        load: Effect.succeed(config),
        save: () => Effect.die("unused"),
        locked: (change) => change,
        initial: () => config,
      }),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer))
  const layerScope = yield* Scope.make()
  yield* Effect.addFinalizer(() => Scope.close(layerScope, Exit.void))
  const context = yield* Layer.buildWithScope(
    Keepalive.layer.pipe(
      Layer.provideMerge(Alerts.layer),
      Layer.provideMerge(StateStore.layer),
      Layer.provideMerge(stubs),
    ),
    layerScope,
  )
  const closeLayer = Scope.close(layerScope, Exit.void)
  const keepalive = Context.get(context, Keepalive)
  const store = Context.get(context, StateStore)

  const maintain = Effect.fnUntraced(function* (
    account: Account,
    expiresAt: number | null,
    lastReading: Reading,
    claudePath = claude,
    snapshot?: StateFile,
  ) {
    const state = snapshot ?? (yield* store.read)
    yield* keepalive.maintain({
      config: makeConfig([work, personal], claudePath),
      account,
      token: token(expiresAt),
      attempt: state.keepalive[account.name],
      lastReading,
    })
  })

  const sessionOf = Effect.fnUntraced(function* (name: string) {
    const file = path.join(out, name)
    for (let attempt = 0; attempt < 250 && !(yield* fs.exists(file)); attempt++) {
      yield* TestClock.withLive(Effect.sleep("20 millis"))
    }
    const [args = "", cwd = "", configDir = "", provider = "", ...entries] = (yield* fs.readFileString(file))
      .trimEnd()
      .split("\n")
    yield* fs.remove(file)
    return { args, cwd, configDir, provider, entries }
  })

  const events = Effect.map(store.events(50), (all) => all.map((event) => `${event.level} ${event.message}`))
  return { fs, path, home, stateDir, out, work, personal, store, maintain, sessionOf, events, closeLayer }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.provide(NodeServices.layer))

describe("Keepalive", () => {
  it.effect("starts a one-line session in its own directory when the token is about to expire", () =>
    run(
      Effect.gen(function* () {
        const { fs, path, stateDir, work, store, maintain, sessionOf, events } = yield* setup
        yield* TestClock.setTime(HOUR)
        yield* maintain(work, HOUR + 5 * MINUTE, ok(HOUR))

        const session = yield* sessionOf("work")
        assert.strictEqual(session.args, "-p --model haiku Reply OK.")
        assert.strictEqual(
          yield* fs.realPath(session.cwd),
          yield* fs.realPath(path.join(stateDir, "keepalive")),
        )
        assert.strictEqual((yield* fs.stat(session.cwd)).mode & 0o777, 0o700)
        assert.deepStrictEqual(session.entries, [])
        assert.strictEqual(session.configDir, work.dir)
        assert.deepStrictEqual(
          (yield* store.read).keepalive["work"],
          new KeepaliveAttempt({ at: HOUR, expiresAtBefore: HOUR + 5 * MINUTE }),
        )
        assert.deepStrictEqual(yield* events, [
          "info token expires in 5 min; started a keepalive session to refresh it",
        ])
      }),
    ),
  )

  it.effect("leaves the session's working directory in place after juggler has exited", () =>
    run(
      Effect.gen(function* () {
        const { fs, work, maintain, sessionOf, closeLayer } = yield* setup
        yield* maintain(work, 2 * MINUTE, ok(0))
        yield* closeLayer
        const session = yield* sessionOf("work")
        assert.isTrue(yield* fs.exists(session.cwd))
      }),
    ),
  )

  it.effect("runs the default account without CLAUDE_CONFIG_DIR", () =>
    run(
      Effect.gen(function* () {
        const { personal, maintain, sessionOf } = yield* setup
        yield* maintain(personal, 2 * MINUTE, ok(0))
        assert.strictEqual((yield* sessionOf("personal")).configDir, "unset")
      }),
    ),
  )

  it.effect("keeps a provider switch in the daemon's environment out of the session", () =>
    run(
      Effect.gen(function* () {
        const { work, maintain, sessionOf } = yield* setup
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            process.env["CLAUDE_CODE_USE_BEDROCK"] = "1"
          }),
          () =>
            Effect.sync(() => {
              delete process.env["CLAUDE_CODE_USE_BEDROCK"]
            }),
        )
        yield* maintain(work, 2 * MINUTE, ok(0))
        assert.strictEqual((yield* sessionOf("work")).provider, "unset")
      }),
    ),
  )

  it.effect("starts a session after a refused probe even when the token looks fresh", () =>
    run(
      Effect.gen(function* () {
        const { work, store, maintain, sessionOf } = yield* setup
        yield* maintain(work, 6 * HOUR, ok(0))
        assert.isUndefined((yield* store.read).keepalive["work"])

        yield* maintain(work, 6 * HOUR, refused(0))
        assert.strictEqual((yield* sessionOf("work")).args, "-p --model haiku Reply OK.")
        assert.isDefined((yield* store.read).keepalive["work"])
      }),
    ),
  )

  it.effect("tries at most once every 10 minutes", () =>
    run(
      Effect.gen(function* () {
        const { work, store, maintain, sessionOf } = yield* setup
        yield* maintain(work, 3 * MINUTE, ok(0))
        yield* sessionOf("work")

        yield* TestClock.setTime(9 * MINUTE)
        yield* maintain(work, 3 * MINUTE, ok(0))
        assert.strictEqual((yield* store.read).keepalive["work"]?.at, 0)

        yield* TestClock.setTime(10 * MINUTE)
        yield* maintain(work, 3 * MINUTE, ok(0))
        yield* sessionOf("work")
        assert.strictEqual((yield* store.read).keepalive["work"]?.at, 10 * MINUTE)
      }),
    ),
  )

  it.effect("starts one session when two ticks act on the same earlier state", () =>
    run(
      Effect.gen(function* () {
        const { work, store, maintain, sessionOf, events } = yield* setup
        const earlier = yield* store.read
        yield* maintain(work, 2 * MINUTE, ok(0))
        yield* sessionOf("work")
        yield* maintain(work, 2 * MINUTE, ok(0), undefined, earlier)
        assert.deepStrictEqual(yield* events, [
          "info token expires in 2 min; started a keepalive session to refresh it",
        ])
      }),
    ),
  )

  it.effect("logs a refresh and forgets the attempt once the expiry moves forward", () =>
    run(
      Effect.gen(function* () {
        const { work, store, maintain, sessionOf, events } = yield* setup
        yield* maintain(work, 8 * MINUTE, ok(0))
        yield* sessionOf("work")

        yield* TestClock.setTime(2 * MINUTE)
        yield* maintain(work, 2 * MINUTE + 8 * HOUR, ok(0))
        assert.isUndefined((yield* store.read).keepalive["work"])
        assert.include(yield* events, "info token refreshed, 8 h left")
      }),
    ),
  )

  it.effect("warns once when the token is still not refreshed after 5 minutes", () =>
    run(
      Effect.gen(function* () {
        const { work, maintain, sessionOf, events } = yield* setup
        yield* maintain(work, 12 * MINUTE, refused(0))
        yield* sessionOf("work")
        const warnings = Effect.map(events, (all) => all.filter((line) => line.startsWith("warn")))

        yield* TestClock.setTime(4 * MINUTE)
        yield* maintain(work, 12 * MINUTE, ok(0))
        assert.deepStrictEqual(yield* warnings, [])

        for (const minute of [5, 6, 7]) {
          yield* TestClock.setTime(minute * MINUTE)
          yield* maintain(work, 12 * MINUTE, ok(0))
        }
        assert.deepStrictEqual(yield* warnings, ["warn token not refreshed 5 min after a keepalive session"])
      }),
    ),
  )

  it.effect("records the attempt and warns when Claude Code cannot be started", () =>
    run(
      Effect.gen(function* () {
        const { path, home, work, store, maintain, events } = yield* setup
        yield* maintain(work, MINUTE, ok(0), path.join(home, "missing-claude"))
        assert.isDefined((yield* store.read).keepalive["work"])
        const [line] = yield* events
        assert.match(
          line ?? "",
          /^warn token expires in 1 min; could not start .*missing-claude for keepalive$/,
        )
      }),
    ),
  )
})
