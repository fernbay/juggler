import { uptime } from "node:os"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Clock, Effect, Exit, FileSystem, Path, Schema, type Scope } from "effect"
import { holdDaemonLock } from "#services/DaemonLock.ts"

const decodeOwner = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

const startOf = Effect.fnUntraced(function* (pid: number) {
  const stat = yield* (yield* FileSystem.FileSystem).readFileString(`/proc/${pid}/stat`)
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]
})

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-lock-" })
  const lockPath = path.join(dir, "daemon.lock")
  const boot = (yield* Clock.currentTimeMillis) - uptime() * 1000
  const writeOwner = (owner: Record<string, unknown>) =>
    fs.writeFileString(lockPath, JSON.stringify({ id: "old", at: 0, start: null, ...owner }))
  const take = Effect.exit(Effect.scoped(holdDaemonLock(lockPath)))
  const owner = Effect.flatMap(fs.readFileString(lockPath), decodeOwner)
  return { fs, lockPath, boot, writeOwner, take, owner }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const isDaemonRunning = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) && String(exit.cause).includes("DaemonRunning")

describe("holdDaemonLock", () => {
  it.effect("refuses while another daemon in this process holds the lock, and releases it", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath, take } = yield* setup
        yield* holdDaemonLock(lockPath)
        assert.isTrue(isDaemonRunning(yield* take))
        assert.isTrue(yield* fs.exists(lockPath))
      }),
    ),
  )

  it.effect("takes over a lock that names its own pid but was left by an earlier process", () =>
    run(
      Effect.gen(function* () {
        const { lockPath, boot, writeOwner, owner } = yield* setup
        yield* writeOwner({ pid: process.pid, boot })
        yield* holdDaemonLock(lockPath)
        assert.notStrictEqual((yield* owner).id, "old")
      }),
    ),
  )

  it.effect("takes over a lock whose live pid was recorded before the last boot", () =>
    run(
      Effect.gen(function* () {
        const { lockPath, boot, writeOwner, owner } = yield* setup
        yield* writeOwner({ pid: process.ppid, boot: boot - 86_400_000 })
        yield* holdDaemonLock(lockPath)
        assert.notStrictEqual((yield* owner).id, "old")
      }),
    ),
  )

  it.effect.skipIf(process.platform !== "linux")(
    "takes over a lock whose live pid now belongs to a process started later",
    () =>
      run(
        Effect.gen(function* () {
          const { lockPath, boot, writeOwner, owner } = yield* setup
          yield* writeOwner({ pid: process.ppid, boot, start: "1" })
          yield* holdDaemonLock(lockPath)
          assert.notStrictEqual((yield* owner).id, "old")
        }),
      ),
  )

  it.effect.skipIf(process.platform !== "linux")("respects a lock whose pid is still the same process", () =>
    run(
      Effect.gen(function* () {
        const { boot, writeOwner, take } = yield* setup
        yield* writeOwner({ pid: process.ppid, boot, start: yield* startOf(process.ppid) })
        assert.isTrue(isDaemonRunning(yield* take))
      }),
    ),
  )

  it.effect.skipIf(process.platform !== "linux")(
    "trusts the boot id and start time over a wall clock that has stepped",
    () =>
      run(
        Effect.gen(function* () {
          const { fs, lockPath, boot, writeOwner, take, owner } = yield* setup
          const start = yield* startOf(process.ppid)
          const bootId = (yield* fs.readFileString("/proc/sys/kernel/random/boot_id")).trim()
          yield* writeOwner({ pid: process.ppid, boot: boot - 6 * 60_000, start })
          assert.isTrue(isDaemonRunning(yield* take))
          yield* writeOwner({ pid: process.ppid, boot: bootId, start })
          assert.isTrue(isDaemonRunning(yield* take))
          yield* writeOwner({ pid: process.ppid, boot: "an-earlier-boot", start })
          yield* holdDaemonLock(lockPath)
          assert.notStrictEqual((yield* owner).id, "old")
        }),
      ),
  )

  it.effect("takes over a lock in a format that cannot name its owner, even with a live pid", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath, owner } = yield* setup
        yield* fs.writeFileString(lockPath, JSON.stringify({ pid: 1, id: "old", at: 0 }))
        yield* holdDaemonLock(lockPath)
        assert.notStrictEqual((yield* owner).id, "old")
      }),
    ),
  )

  it.effect("takes over a lock left by a process that has exited", () =>
    run(
      Effect.gen(function* () {
        const { lockPath, writeOwner, owner } = yield* setup
        yield* writeOwner({ pid: 2_147_483_647, boot: 0 })
        yield* holdDaemonLock(lockPath)
        assert.notStrictEqual((yield* owner).id, "old")
      }),
    ),
  )

  it.live("refuses while another starter is breaking a dead owner's lock", () =>
    run(
      Effect.gen(function* () {
        const { fs, lockPath, writeOwner, take } = yield* setup
        yield* writeOwner({ pid: 2_147_483_647, boot: 0 })
        yield* fs.writeFileString(`${lockPath}.break`, "")
        assert.isTrue(isDaemonRunning(yield* take))
        assert.isTrue(yield* fs.exists(lockPath))
      }),
    ),
  )
})
