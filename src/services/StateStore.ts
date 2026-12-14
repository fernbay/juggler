import {
  Array as Arr,
  Clock,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Record,
  Schema,
} from "effect"
import { isAccountName, JugglerEvent, Marker, Reading, SessionRecord, StateFile } from "#domain/Domain.ts"
import { StateError } from "#domain/Errors.ts"
import { type LockError, uniqueId, withFileLock } from "#services/FileLock.ts"
import { Paths } from "#services/Paths.ts"

const SAMPLES_ROTATE_BYTES = 5 * 1024 * 1024
const EVENTS_ROTATE_BYTES = 1024 * 1024
const SESSIONS_ROTATE_BYTES = 1024 * 1024
const CORRUPT_MARKER_GRACE_MILLIS = 10 * 60_000

const StateJson = Schema.fromJsonString(StateFile, { space: 2 })
const SampleLine = Schema.fromJsonString(Schema.Struct({ account: Schema.String, reading: Reading }))
const EventLine = Schema.fromJsonString(JugglerEvent)
const SessionLine = Schema.fromJsonString(SessionRecord)
const MarkerJson = Schema.fromJsonString(Marker, { space: 2 })
const AnyJson = Schema.fromJsonString(Schema.Unknown)
const Family = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]+$/))

const isSameMarker = (a: Marker, b: Marker) =>
  a.setAt === b.setAt && a.until === b.until && a.statedReset === b.statedReset && a.reason === b.reason

const isJson = (text: string) => Option.isSome(Schema.decodeUnknownOption(AnyJson)(text))
const isFamily = Schema.is(Family)

const failWith = (message: string) => Effect.mapError((cause: unknown) => new StateError({ message, cause }))

const lockFailed = (error: LockError) =>
  new StateError({
    message: error.held ? "state.lock is held by another juggler process" : "could not take state.lock",
    cause: error.cause,
  })

// A transient failure keeps the last good reading until it is stale, so one network blip does not
// turn a known account into an unknown one. A dead login or a missing CLI replaces it at once, so
// the router closes the account. Once a failure replaces it, the good reading moves to lastUsage, where the router
// still honours a window it showed full until that window resets.
export const failsEverySession = (reading: Reading) =>
  Predicate.isTagged(reading, "ProbeFailed") &&
  (reading.reason === "signed_out" || reading.reason === "no_credentials" || reading.reason === "unavailable")

const mergeReading = (previous: Reading | undefined, next: Reading, staleMillis: number): Reading =>
  Predicate.isTagged(next, "ProbeFailed") &&
  !failsEverySession(next) &&
  Predicate.isTagged(previous, "Usage") &&
  next.at - previous.at <= staleMillis
    ? previous
    : next

export const withReading = (
  state: StateFile,
  name: string,
  next: Reading,
  staleMillis: number,
): StateFile => {
  const previous = state.readings[name]
  const merged = mergeReading(previous, next, staleMillis)
  const lastUsage = state.lastUsage ?? {}
  return new StateFile({
    ...state,
    readings: { ...state.readings, [name]: merged },
    lastUsage: Predicate.isTagged(merged, "Usage")
      ? Record.remove(lastUsage, name)
      : Predicate.isTagged(previous, "Usage")
        ? Record.set(lastUsage, name, previous)
        : lastUsage,
  })
}

export class StateStore extends Context.Service<
  StateStore,
  {
    readonly read: Effect.Effect<StateFile, StateError>
    readonly update: (f: (state: StateFile) => StateFile) => Effect.Effect<StateFile, StateError>
    readonly appendSample: (account: string, reading: Reading) => Effect.Effect<void, StateError>
    readonly samples: (account: string, since: number) => Effect.Effect<ReadonlyArray<Reading>, StateError>
    readonly appendEvent: (event: JugglerEvent) => Effect.Effect<void, StateError>
    readonly events: (limit: number) => Effect.Effect<ReadonlyArray<JugglerEvent>, StateError>
    readonly appendSession: (record: SessionRecord) => Effect.Effect<void, StateError>
    readonly sessions: (since: number) => Effect.Effect<ReadonlyArray<SessionRecord>, StateError>
    readonly markers: Effect.Effect<ReadonlyArray<Marker>, StateError>
    readonly setMarker: (marker: Marker) => Effect.Effect<void, StateError>
    readonly clearMarker: (marker: Marker) => Effect.Effect<boolean, StateError>
  }
>()("juggler/StateStore") {
  static readonly layer = Layer.effect(
    StateStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { stateDir } = yield* Paths
      const statePath = path.join(stateDir, "state.json")
      const lockPath = path.join(stateDir, "state.lock")
      const markersDir = path.join(stateDir, "markers")

      const ensureDir = (dir: string) => fs.makeDirectory(dir, { recursive: true, mode: 0o700 })

      const readOptional = (file: string) =>
        fs.readFileString(file).pipe(
          Effect.map(Option.some),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
        )

      const writeAtomic = Effect.fnUntraced(function* (target: string, data: string) {
        const temp = `${target}.${yield* uniqueId}.tmp`
        yield* fs.writeFileString(temp, data, { flag: "wx", mode: 0o600 }).pipe(
          Effect.andThen(fs.rename(temp, target)),
          Effect.onError(() => Effect.ignore(fs.remove(temp, { force: true }))),
        )
      })

      const readState = Effect.gen(function* () {
        const text = yield* readOptional(statePath).pipe(failWith("could not read state.json"))
        if (Option.isNone(text)) return StateFile.empty
        return yield* Schema.decodeEffect(StateJson)(text.value).pipe(
          failWith("state.json is not valid; remove it to start with an empty state"),
        )
      })

      const locked = <A, E>(use: Effect.Effect<A, E>) =>
        withFileLock(lockPath, use, lockFailed).pipe(Effect.provideService(FileSystem.FileSystem, fs))

      const update = Effect.fn("StateStore.update")(function* (f: (state: StateFile) => StateFile) {
        yield* ensureDir(stateDir).pipe(failWith("could not create the state directory"))
        return yield* locked(
          Effect.gen(function* () {
            const next = f(yield* readState)
            const text = yield* Schema.encodeEffect(StateJson)(next).pipe(failWith("state is not valid"))
            yield* writeAtomic(statePath, text).pipe(failWith("could not write state.json"))
            return next
          }),
        )
      })

      const rotate = (file: string, limit: number) =>
        fs.stat(file).pipe(
          Effect.flatMap((info) => (info.size >= BigInt(limit) ? fs.rename(file, `${file}.1`) : Effect.void)),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
        )

      const appendLine = (name: string, line: string, rotateAt: number) => {
        const file = path.join(stateDir, name)
        return ensureDir(stateDir).pipe(
          Effect.andThen(rotate(file, rotateAt)),
          Effect.andThen(fs.writeFileString(file, `${line}\n`, { flag: "a", mode: 0o600 })),
          failWith(`could not append to ${name}`),
        )
      }

      // Lines that do not decode (a torn final line, a hand edit, an older format) are skipped.
      const readLines = <A>(codec: Schema.Codec<A, string>, names: ReadonlyArray<string>) => {
        const decode = Schema.decodeUnknownOption(codec)
        return Effect.forEach(names, (name) => readOptional(path.join(stateDir, name))).pipe(
          Effect.map((texts) =>
            Arr.getSomes(Arr.getSomes(texts).flatMap((text) => text.split("\n").map((line) => decode(line)))),
          ),
          failWith(`could not read ${names.at(-1)}`),
        )
      }

      const encodeLine = <A>(codec: Schema.Codec<A, string>, value: A) =>
        Schema.encodeEffect(codec)(value).pipe(failWith("could not encode a state record"))

      const markerPath = Effect.fnUntraced(function* (account: string, family: string | null) {
        if (!isAccountName(account) || (family !== null && !isFamily(family))) {
          return yield* new StateError({ message: `invalid marker name ${account}/${family}`, cause: null })
        }
        return path.join(markersDir, `${account}.${family ?? "_all"}.json`)
      })

      // Markers are written atomically, so a file that is not JSON at all and has sat unchanged for a
      // while is debris. A file that is JSON but not a Marker may come from another juggler version.
      const removeIfDebris = Effect.fnUntraced(function* (file: string, text: string) {
        if (isJson(text)) return
        const now = yield* Clock.currentTimeMillis
        const info = yield* fs.stat(file)
        if (Option.exists(info.mtime, (mtime) => now - mtime.getTime() > CORRUPT_MARKER_GRACE_MILLIS)) {
          yield* fs.remove(file, { force: true })
        }
      })

      const readMarker = Effect.fnUntraced(function* (name: string) {
        const file = path.join(markersDir, name)
        const text = yield* readOptional(file)
        if (Option.isNone(text)) return Option.none<Marker>()
        const marker = Schema.decodeUnknownOption(MarkerJson)(text.value)
        if (Option.isNone(marker)) {
          yield* removeIfDebris(file, text.value).pipe(
            Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
          )
        }
        return marker
      })

      const markers = fs.readDirectory(markersDir).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed<Array<string>>([])),
        Effect.flatMap((names) =>
          Effect.forEach(names.filter((name) => name.endsWith(".json")).toSorted(), readMarker),
        ),
        Effect.map(Arr.getSomes),
        failWith("could not read markers"),
        Effect.withSpan("StateStore.markers"),
      )

      return StateStore.of({
        read: readState.pipe(Effect.withSpan("StateStore.read")),
        update,
        appendSample: Effect.fn("StateStore.appendSample")(function* (account: string, reading: Reading) {
          const line = yield* encodeLine(SampleLine, { account, reading })
          yield* appendLine("samples.jsonl", line, SAMPLES_ROTATE_BYTES)
        }),
        samples: Effect.fn("StateStore.samples")(function* (account: string, since: number) {
          const lines = yield* readLines(SampleLine, ["samples.jsonl.1", "samples.jsonl"])
          return lines.filter((s) => s.account === account && s.reading.at >= since).map((s) => s.reading)
        }),
        appendEvent: Effect.fn("StateStore.appendEvent")(function* (event: JugglerEvent) {
          yield* appendLine("events.jsonl", yield* encodeLine(EventLine, event), EVENTS_ROTATE_BYTES)
        }),
        events: Effect.fn("StateStore.events")(function* (limit: number) {
          const events = yield* readLines(EventLine, ["events.jsonl.1", "events.jsonl"])
          return limit > 0 ? Arr.takeRight(events, limit) : []
        }),
        appendSession: Effect.fn("StateStore.appendSession")(function* (record: SessionRecord) {
          yield* appendLine("sessions.jsonl", yield* encodeLine(SessionLine, record), SESSIONS_ROTATE_BYTES)
        }),
        sessions: Effect.fn("StateStore.sessions")(function* (since: number) {
          const records = yield* readLines(SessionLine, ["sessions.jsonl.1", "sessions.jsonl"])
          return records.filter((record) => record.at >= since)
        }),
        markers,
        setMarker: Effect.fn("StateStore.setMarker")(function* (marker: Marker) {
          const file = yield* markerPath(marker.account, marker.family)
          const text = yield* Schema.encodeEffect(MarkerJson)(marker).pipe(failWith("marker is not valid"))
          const write = writeAtomic(file, text).pipe(
            failWith(`could not write the marker for ${marker.account}`),
          )
          yield* ensureDir(markersDir).pipe(
            failWith("could not create the markers directory"),
            Effect.andThen(locked(write)),
          )
        }),
        // Removes the file only while it still holds the marker that was judged: `juggler limited`
        // may have replaced it since, and a concurrent tick may have cleared it already.
        clearMarker: Effect.fn("StateStore.clearMarker")(function* (marker: Marker) {
          const file = yield* markerPath(marker.account, marker.family)
          const clear = Effect.gen(function* () {
            const current = Option.flatMap(yield* readOptional(file), Schema.decodeUnknownOption(MarkerJson))
            if (!Option.exists(current, (found) => isSameMarker(found, marker))) return false
            yield* fs.remove(file, { force: true })
            return true
          }).pipe(failWith(`could not clear the marker for ${marker.account}`))
          yield* ensureDir(stateDir).pipe(failWith("could not create the state directory"))
          return yield* locked(clear)
        }),
      })
    }),
  )
}
