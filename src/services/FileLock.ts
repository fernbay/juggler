import { Clock, Effect, FileSystem, Option, Random, Schedule, Schema } from "effect"

const STALE_MILLIS = 30_000
const GUARD_STALE_MILLIS = 5_000
const retry = Schedule.spaced("25 millis").pipe(Schedule.upTo({ duration: "40 seconds" }))

const LockJson = Schema.fromJsonString(Schema.Struct({ id: Schema.String, at: Schema.Number }))
const decodeLock = Schema.decodeUnknownOption(LockJson)

export class LockError extends Schema.TaggedError<LockError>()("LockError", {
  held: Schema.Boolean,
  cause: Schema.Defect(),
}) {}

class Busy extends Schema.TaggedError<Busy>()("Busy", {}) {}

export const uniqueId = Effect.map(Random.nextInt, (n) => `${process.pid}-${n.toString(36)}`)

const takeGuard = Effect.fnUntraced(function* (guard: string) {
  const fs = yield* FileSystem.FileSystem
  const create = fs.writeFileString(guard, "", { flag: "wx", mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
  )
  if (yield* create) return true
  const now = yield* Clock.currentTimeMillis
  const abandoned = yield* fs.stat(guard).pipe(
    Effect.map((info) =>
      Option.exists(info.mtime, (mtime) => Math.abs(now - mtime.getTime()) > GUARD_STALE_MILLIS),
    ),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
  )
  if (!abandoned) return false
  yield* fs.remove(guard, { force: true })
  return yield* create
})

// Breakers take `<lock>.break` with O_EXCL, so only one at a time re-checks the lock and moves it
// aside. A live owner that releases between that check and the rename lets the next newcomer's lock
// be moved; the window is two syscalls wide and accepted. Never link a moved lock back: by then a
// newer owner may hold the path.
export const breakDeadLock = Effect.fnUntraced(function* <E, R>(
  lockPath: string,
  id: string,
  isDead: Effect.Effect<boolean, E, R>,
) {
  const fs = yield* FileSystem.FileSystem
  const guard = `${lockPath}.break`
  if (!(yield* takeGuard(guard))) return false
  return yield* Effect.gen(function* () {
    if (!(yield* isDead)) return false
    const aside = `${lockPath}.${id}.stale`
    const moved = yield* fs.rename(lockPath, aside).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
    )
    if (moved) yield* fs.remove(aside, { force: true })
    return moved
  }).pipe(Effect.ensuring(Effect.ignore(fs.remove(guard, { force: true }))))
})

// The lock file is created with O_EXCL. One older than 30 s belongs to a process that died holding it.
export const withFileLock = Effect.fnUntraced(function* <A, E, R, E2>(
  lockPath: string,
  use: Effect.Effect<A, E, R>,
  onLockError: (error: LockError) => E2,
) {
  const fs = yield* FileSystem.FileSystem
  const id = yield* uniqueId

  const readOptional = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(Option.some),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
    )

  const ageOf = Effect.fnUntraced(function* (file: string) {
    const now = yield* Clock.currentTimeMillis
    const text = yield* readOptional(file)
    if (Option.isNone(text)) return Option.none<number>()
    const owner = decodeLock(text.value)
    if (Option.isSome(owner)) return Option.some(now - owner.value.at)
    // A writer may have created the file but not written it yet; judge it by its mtime.
    const info = yield* fs.stat(file)
    return Option.map(info.mtime, (mtime) => now - mtime.getTime())
  })

  // A negative age is a wall clock stepped back since the lock was taken; only a step larger than
  // the stale window counts.
  const isStale = ageOf(lockPath).pipe(
    Effect.map(Option.exists((age) => Math.abs(age) > STALE_MILLIS)),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
  )

  const create = Effect.gen(function* () {
    const content = yield* Schema.encodeEffect(LockJson)({ id, at: yield* Clock.currentTimeMillis })
    return yield* fs.writeFileString(lockPath, content, { flag: "wx", mode: 0o600 }).pipe(
      Effect.as(true),
      Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.succeed(false)),
    )
  })

  const attempt = Effect.gen(function* () {
    if (yield* create) return
    if ((yield* isStale) && (yield* breakDeadLock(lockPath, id, isStale)) && (yield* create)) return
    return yield* new Busy()
  })

  const acquire = attempt.pipe(
    Effect.retry({ schedule: retry, while: Schema.is(Busy) }),
    Effect.catchTags({
      Busy: (cause) => Effect.fail(new LockError({ held: true, cause })),
      PlatformError: (cause) => Effect.fail(new LockError({ held: false, cause })),
      SchemaError: (cause) => Effect.fail(new LockError({ held: false, cause })),
    }),
    Effect.mapError(onLockError),
  )

  const release = readOptional(lockPath).pipe(
    Effect.flatMap((text) =>
      Option.exists(Option.flatMap(text, decodeLock), (owner) => owner.id === id)
        ? fs.remove(lockPath, { force: true })
        : Effect.void,
    ),
    Effect.ignore,
  )

  return yield* Effect.acquireUseRelease(
    acquire,
    () => use,
    () => release,
  )
})
