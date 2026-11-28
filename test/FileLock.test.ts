import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Fiber, FileSystem, Path, type Scope } from "effect"
import { withFileLock } from "#services/FileLock.ts"

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-filelock-" })
  return { fs, lockPath: path.join(dir, "x.lock") }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const lockFailed = (error: { readonly held: boolean }) => `lock failed, held=${error.held}`

describe("withFileLock", () => {
  it.effect("holds the lock while the effect runs and removes it afterwards, also on failure", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath } = yield* setup
        const seen = yield* withFileLock(lockPath, fs.exists(lockPath), lockFailed)
        assert.isTrue(seen)
        assert.isFalse(yield* fs.exists(lockPath))

        const error = yield* Effect.flip(withFileLock(lockPath, Effect.fail("boom"), lockFailed))
        assert.strictEqual(error, "boom")
        assert.isFalse(yield* fs.exists(lockPath))
      }),
    ),
  )

  it.live("judges a lock its owner never wrote by its modification time", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath } = yield* setup
        yield* fs.writeFileString(lockPath, "")
        // Numeric times are in seconds, as for fs.utimes.
        const old = ((yield* Clock.currentTimeMillis) - 60_000) / 1000
        yield* fs.utimes(lockPath, old, old)
        assert.strictEqual(yield* withFileLock(lockPath, Effect.succeed("ran"), lockFailed), "ran")
      }),
    ),
  )

  it.effect("breaks a lock stamped further ahead than the stale window, as after a clock step back", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath } = yield* setup
        const now = yield* Clock.currentTimeMillis
        yield* fs.writeFileString(lockPath, JSON.stringify({ id: "ahead", at: now + 60_000 }))
        assert.strictEqual(yield* withFileLock(lockPath, Effect.succeed("ran"), lockFailed), "ran")
      }),
    ),
  )

  it.live("never moves a lock that another process took after the old one was judged stale", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath } = yield* setup
        const at = (yield* Clock.currentTimeMillis) - 60_000
        yield* fs.writeFileString(lockPath, JSON.stringify({ id: "dead", at }))
        const inside = new Set<string>()
        let most = 0
        const holder = (name: string) =>
          withFileLock(
            lockPath,
            Effect.gen(function* () {
              inside.add(name)
              most = Math.max(most, inside.size)
              yield* Effect.sleep("200 millis")
              inside.delete(name)
            }),
            lockFailed,
          )
        // The first breaker pauses just before its rename while two more processes go for the lock.
        const others: Array<Fiber.Fiber<void, string>> = []
        const racing: FileSystem.FileSystem = {
          ...fs,
          rename: (from, to) =>
            Effect.gen(function* () {
              if (from !== lockPath || others.length > 0) return yield* fs.rename(from, to)
              others.push(yield* Effect.forkDetach(withRacing(holder("A"))))
              yield* Effect.sleep("100 millis")
              yield* fs.rename(from, to)
              others.push(yield* Effect.forkDetach(withRacing(holder("C"))))
              yield* Effect.sleep("100 millis")
            }),
        }
        const withRacing = Effect.provideService(FileSystem.FileSystem, racing)
        yield* withRacing(holder("B"))
        yield* Fiber.joinAll(others)
        assert.strictEqual(most, 1)
      }),
    ),
  )
})
