import { uptime } from "node:os"
import { Clock, Effect, FileSystem, Option, Predicate, Random, Schema } from "effect"
import { DaemonRunning, StateError } from "#domain/Errors.ts"
import { breakDeadLock } from "#services/FileLock.ts"

const BOOT_TOLERANCE_MILLIS = 5 * 60_000

const Owner = Schema.Struct({
  pid: Schema.Int,
  id: Schema.String,
  at: Schema.Number,
  boot: Schema.Union([Schema.String, Schema.Number]),
  start: Schema.NullOr(Schema.String),
})
type Owner = typeof Owner.Type
const LockOwner = Schema.fromJsonString(Owner)
const decodeOwner = Schema.decodeUnknownOption(LockOwner)

// Lock ids this process holds. A lock naming this pid with any other id was left by an earlier
// process that had the same pid.
const held = new Set<string>()

const isAlive = (pid: number) =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return Predicate.hasProperty(error, "code") && error.code === "EPERM"
    }
  })

const bootTime = Effect.map(Clock.currentTimeMillis, (now) => now - uptime() * 1000)

// Linux names each boot; the estimate from the wall clock is only for systems without /proc.
const currentBoot = (fs: FileSystem.FileSystem) =>
  fs.readFileString("/proc/sys/kernel/random/boot_id").pipe(
    Effect.map((text): string | number => text.trim()),
    Effect.catch(() => bootTime),
  )

// Linux only: field 22 of /proc/<pid>/stat is the start time in ticks since boot. The command name
// before it is in parentheses and may itself contain spaces or parentheses.
const startTicks = (fs: FileSystem.FileSystem, pid: number | "self") =>
  fs.readFileString(`/proc/${pid}/stat`).pipe(
    Effect.map((text) => text.slice(text.lastIndexOf(")") + 2).split(" ")[19] ?? null),
    Effect.orElseSucceed(() => null),
  )

const failed = (cause: unknown) =>
  Effect.fail(new StateError({ message: "could not take daemon.lock", cause }))

// A live pid is not enough: after a crash or a reboot the recorded pid often belongs to another process.
// A lock that does not decode cannot prove its owner and is taken over like a dead one.
const isRunning = Effect.fnUntraced(function* (fs: FileSystem.FileSystem, owner: Owner) {
  if (owner.pid === process.pid) return held.has(owner.id)
  if (!(yield* isAlive(owner.pid))) return false
  if (Predicate.isString(owner.boot)) {
    if (owner.boot !== (yield* currentBoot(fs))) return false
  } else if (owner.start === null) {
    // The wall clock can step, so the estimate is used only when no start time can confirm the pid.
    if (Math.abs(owner.boot - (yield* bootTime)) > BOOT_TOLERANCE_MILLIS) return false
  }
  if (owner.start === null) return true
  const current = yield* startTicks(fs, owner.pid)
  return current === null || current === owner.start
})

export const holdDaemonLock = Effect.fnUntraced(function* (lockPath: string) {
  const fs = yield* FileSystem.FileSystem
  const id = `${process.pid}-${(yield* Random.nextInt).toString(36)}`
  const start = yield* startTicks(fs, "self")

  // The owner is written to a private file and hard-linked into place, so the lock never exists
  // half written and two starters cannot both create it.
  const create = Effect.gen(function* () {
    const owner = {
      pid: process.pid,
      id,
      at: yield* Clock.currentTimeMillis,
      boot: yield* currentBoot(fs),
      start,
    }
    const temp = `${lockPath}.${id}.tmp`
    yield* fs.writeFileString(temp, yield* Schema.encodeEffect(LockOwner)(owner), { flag: "wx", mode: 0o600 })
    return yield* fs.link(temp, lockPath).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
      Effect.ensuring(Effect.ignore(fs.remove(temp, { force: true }))),
    )
  })

  const heldByRunningDaemon = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(decodeOwner),
      Effect.flatMap((owner) => (Option.isSome(owner) ? isRunning(fs, owner.value) : Effect.succeed(false))),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    )

  const ownerIsGone = Effect.map(heldByRunningDaemon(lockPath), (running) => !running)

  const take = Effect.gen(function* () {
    if (yield* create) return
    if (yield* heldByRunningDaemon(lockPath)) return yield* new DaemonRunning({ lockPath })
    yield* breakDeadLock(lockPath, id, ownerIsGone)
    if (!(yield* create)) return yield* new DaemonRunning({ lockPath })
  })

  const release = fs.readFileString(lockPath).pipe(
    Effect.flatMap((text) =>
      Option.exists(decodeOwner(text), (owner) => owner.id === id)
        ? fs.remove(lockPath, { force: true })
        : Effect.void,
    ),
    Effect.ignore,
    Effect.ensuring(Effect.sync(() => held.delete(id))),
  )

  yield* Effect.acquireRelease(
    Effect.sync(() => held.add(id)).pipe(
      Effect.andThen(take),
      Effect.onError(() => Effect.sync(() => held.delete(id))),
      Effect.catchTags({ PlatformError: failed, SchemaError: failed }),
    ),
    () => release,
  )
})
