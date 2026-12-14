import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, FileSystem, Layer, Path, type Scope } from "effect"
import { TestClock } from "effect/testing"
import {
  JugglerEvent,
  Marker,
  ProbeFailed,
  SessionRecord,
  StateFile,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-state-" })
  const stateDir = path.join(home, ".local", "state", "juggler")
  const paths = Layer.succeed(Paths, {
    home,
    configFile: path.join(home, ".config", "juggler", "config.toml"),
    stateDir,
    claudeHome: path.join(home, ".claude"),
  })
  const store = yield* Effect.provide(
    Effect.gen(function* () {
      return yield* StateStore
    }),
    StateStore.layer.pipe(Layer.provide(paths)),
  )
  return { fs, store, stateDir, file: (name: string) => path.join(stateDir, name) }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.provide(NodeServices.layer))

const usage = (at: number) =>
  new Usage({
    at,
    session: new UsageWindow({ pct: 10, resetsAt: null }),
    weekly: null,
    models: {},
    locked: false,
  })

const event = (at: number, message: string) => new JugglerEvent({ at, level: "info", account: null, message })

const marker = (account: string, family: string | null) =>
  new Marker({ account, family, setAt: 0, until: 3_600_000, statedReset: null, reason: "limited" })

const record = (at: number) =>
  new SessionRecord({ at, account: "work", client: "ci", model: "opus", seconds: 3, exitCode: 0 })

const mode = (fs: FileSystem.FileSystem, file: string) =>
  Effect.map(fs.stat(file), (info) => info.mode & 0o777)

describe("StateStore state.json", () => {
  it.effect("reads a missing file as the empty state", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        assert.deepStrictEqual(yield* store.read, StateFile.empty)
      }),
    ),
  )

  it.effect("fails on a corrupt file instead of overwriting it", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, stateDir, file } = yield* setup
        yield* fs.makeDirectory(stateDir, { recursive: true })
        yield* fs.writeFileString(file("state.json"), "{ not json")
        const read = yield* Effect.exit(store.read)
        const update = yield* Effect.exit(store.update((s) => s))
        assert.isTrue(Exit.isFailure(read))
        assert.isTrue(Exit.isFailure(update))
        assert.strictEqual(yield* fs.readFileString(file("state.json")), "{ not json")
      }),
    ),
  )

  it.effect("round-trips readings and writes private files", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, stateDir, file } = yield* setup
        const failed = new ProbeFailed({ at: 5, reason: "network", detail: "timeout" })
        const next = yield* store.update(
          (s) => new StateFile({ ...s, tickedAt: 5, readings: { work: usage(5), home: failed } }),
        )
        assert.deepStrictEqual(yield* store.read, next)
        assert.strictEqual(yield* mode(fs, stateDir), 0o700)
        assert.strictEqual(yield* mode(fs, file("state.json")), 0o600)
        assert.deepStrictEqual((yield* fs.readDirectory(stateDir)).toSorted(), ["state.json"])
      }),
    ),
  )

  it.live("does not lose writes from concurrent updates", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        const keys = Array.from({ length: 25 }, (_, i) => `alert-${i}`)
        yield* Effect.forEach(
          keys,
          (key) => store.update((s) => new StateFile({ ...s, alerted: { ...s.alerted, [key]: 1 } })),
          { concurrency: "unbounded" },
        )
        assert.deepStrictEqual(Object.keys((yield* store.read).alerted).toSorted(), keys.toSorted())
      }),
    ),
  )

  it.effect("breaks a lock older than 30 seconds", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, stateDir, file } = yield* setup
        yield* fs.makeDirectory(stateDir, { recursive: true })
        yield* fs.writeFileString(file("state.lock"), JSON.stringify({ id: "crashed", at: 0 }))
        yield* TestClock.setTime(31_000)
        const next = yield* store.update((s) => new StateFile({ ...s, tickedAt: 31_000 }))
        assert.strictEqual(next.tickedAt, 31_000)
        assert.isFalse(yield* fs.exists(file("state.lock")))
      }),
    ),
  )
})

describe("StateStore jsonl files", () => {
  it.effect("filters samples by account and time", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, file } = yield* setup
        yield* store.appendSample("work", usage(10))
        yield* store.appendSample("home", usage(20))
        yield* store.appendSample("work", usage(30))
        assert.deepStrictEqual(yield* store.samples("work", 20), [usage(30)])
        assert.strictEqual(yield* mode(fs, file("samples.jsonl")), 0o600)
      }),
    ),
  )

  it.effect("skips lines that do not decode", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, file } = yield* setup
        yield* store.appendEvent(event(1, "first"))
        yield* fs.writeFileString(file("events.jsonl"), 'garbage\n{"at":2}\n\n{"at":3,"lev', { flag: "a" })
        yield* fs.writeFileString(file("events.jsonl"), "\n", { flag: "a" })
        yield* store.appendEvent(event(4, "second"))
        const events = yield* store.events(10)
        assert.deepStrictEqual(
          events.map((e) => e.message),
          ["first", "second"],
        )
        assert.deepStrictEqual(
          (yield* store.events(1)).map((e) => e.message),
          ["second"],
        )
        assert.deepStrictEqual(yield* store.events(0), [])
      }),
    ),
  )

  it.effect("rotates sessions at 1 MiB, still reading the rotated file", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, stateDir, file } = yield* setup
        yield* fs.makeDirectory(stateDir, { recursive: true })
        yield* store.appendSession(record(1))
        yield* fs.writeFileString(file("sessions.jsonl"), `${"x".repeat(1024 * 1024)}\n`, { flag: "a" })
        yield* store.appendSession(record(2))
        assert.isTrue(yield* fs.exists(file("sessions.jsonl.1")))
        assert.deepStrictEqual(
          (yield* store.sessions(0)).map((session) => session.at),
          [1, 2],
        )
      }),
    ),
  )

  it.effect("rotates samples at 5 MiB and events at 1 MiB, still reading the rotated file", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, stateDir, file } = yield* setup
        yield* fs.makeDirectory(stateDir, { recursive: true })
        yield* store.appendSample("work", usage(1))
        yield* fs.writeFileString(file("samples.jsonl"), "x".repeat(5 * 1024 * 1024), { flag: "a" })
        yield* store.appendSample("work", usage(2))
        assert.isTrue(yield* fs.exists(file("samples.jsonl.1")))
        assert.deepStrictEqual(yield* store.samples("work", 0), [usage(1), usage(2)])

        yield* fs.writeFileString(file("events.jsonl"), `${"x".repeat(1024 * 1024 - 2)}\n`)
        yield* store.appendEvent(event(1, "below"))
        assert.isFalse(yield* fs.exists(file("events.jsonl.1")))
        yield* store.appendEvent(event(2, "above"))
        assert.isTrue(yield* fs.exists(file("events.jsonl.1")))
        assert.deepStrictEqual(
          (yield* store.events(10)).map((e) => e.message),
          ["below", "above"],
        )
        assert.strictEqual(
          yield* fs.readFileString(file("events.jsonl")),
          `{"at":"1970-01-01T00:00:00.002Z","level":"info","account":null,"message":"above"}\n`,
        )
      }),
    ),
  )

  it.effect("returns sessions since a time", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        yield* store.appendSession(record(100))
        yield* store.appendSession(record(200))
        assert.deepStrictEqual(yield* store.sessions(150), [record(200)])
      }),
    ),
  )
})

describe("StateStore markers", () => {
  it.effect("sets, lists and clears markers per account and family", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, file } = yield* setup
        assert.deepStrictEqual(yield* store.markers, [])
        yield* store.setMarker(marker("work", "opus"))
        yield* store.setMarker(marker("work", null))
        yield* store.setMarker(marker("home", "sonnet"))
        assert.deepStrictEqual((yield* fs.readDirectory(file("markers"))).toSorted(), [
          "home.sonnet.json",
          "work._all.json",
          "work.opus.json",
        ])
        assert.strictEqual(yield* mode(fs, file("markers/work.opus.json")), 0o600)
        assert.strictEqual((yield* store.markers).length, 3)
        assert.isTrue(yield* store.clearMarker(marker("work", null)))
        assert.isFalse(yield* store.clearMarker(marker("work", "haiku")))
        assert.deepStrictEqual(
          (yield* store.markers).map((m) => `${m.account}.${m.family}`),
          ["home.sonnet", "work.opus"],
        )
      }),
    ),
  )

  it.effect("clears a marker only while the file still holds the one that was judged", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        const judged = marker("work", null)
        yield* store.setMarker(new Marker({ ...judged, setAt: 60_000 }))
        assert.isFalse(yield* store.clearMarker(judged))
        assert.deepStrictEqual(
          (yield* store.markers).map((m) => m.setAt),
          [60_000],
        )
      }),
    ),
  )

  it.effect("rejects names that would escape the markers directory", () =>
    run(
      Effect.gen(function* () {
        const { store } = yield* setup
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.setMarker(marker("../work", null)))))
        assert.isTrue(Exit.isFailure(yield* Effect.exit(store.clearMarker(marker("work", "../../x")))))
      }),
    ),
  )

  it.effect("skips bad marker files and removes only old non-JSON ones", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, file } = yield* setup
        yield* store.setMarker(marker("work", "opus"))
        yield* fs.writeFileString(file("markers/old.opus.json"), "{ torn")
        yield* fs.utimes(file("markers/old.opus.json"), 0, 0)
        yield* fs.writeFileString(file("markers/fresh.opus.json"), "{ torn")
        yield* fs.writeFileString(file("markers/future.opus.json"), '{"format":2}')
        yield* fs.utimes(file("markers/future.opus.json"), 0, 0)
        yield* TestClock.setTime(11 * 60_000)

        assert.deepStrictEqual(
          (yield* store.markers).map((m) => m.account),
          ["work"],
        )
        assert.isFalse(yield* fs.exists(file("markers/old.opus.json")))
        assert.isTrue(yield* fs.exists(file("markers/fresh.opus.json")))
        assert.isTrue(yield* fs.exists(file("markers/future.opus.json")))
      }),
    ),
  )
})
