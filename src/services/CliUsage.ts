import { DateTime, Duration, Effect, Option, type PlatformError, Predicate, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import pkg from "#package.json" with { type: "json" }
import {
  type Account,
  ProbeFailed,
  type ProbeFailureReason,
  type Reading,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { familyOf, knownFamilies } from "#domain/Model.ts"
import { dirEnv } from "#services/AccountEnv.ts"

const TIMEOUT = Duration.seconds(30)
// The scope waits for the child to exit, so one that ignores SIGTERM would hold the probe past TIMEOUT.
const FORCE_KILL_AFTER = Duration.seconds(2)
const DAY_MINUTES = 24 * 60

const failed = (at: number, reason: ProbeFailureReason, detail: string) =>
  new ProbeFailed({ at, reason, detail })

// Codex: `codex app-server` speaks JSON-RPC over stdio. account/rateLimits/read asks the backend for
// the plan's windows without starting a turn, so a probe spends no quota. The server drops requests
// still queued when stdin closes, so stdin stays open until the answer arrives.

const CodexWindow = Schema.NullOr(
  Schema.Struct({
    usedPercent: Schema.Number,
    windowDurationMins: Schema.optional(Schema.NullOr(Schema.Number)),
    resetsAt: Schema.optional(Schema.NullOr(Schema.Number)),
  }),
)
type CodexWindow = typeof CodexWindow.Type

const CodexLimits = Schema.Struct({
  ordinaryUsageAllowed: Schema.optional(Schema.NullOr(Schema.Boolean)),
  rateLimits: Schema.Struct({
    primary: Schema.optional(CodexWindow),
    secondary: Schema.optional(CodexWindow),
  }),
})
export type CodexLimits = typeof CodexLimits.Type
const decodeCodexLimits = Schema.decodeUnknownOption(CodexLimits)

const RpcReply = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.optional(Schema.Unknown),
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(
      Schema.Struct({ code: Schema.optional(Schema.Number), message: Schema.optional(Schema.String) }),
    ),
  }),
)
const decodeReply = Schema.decodeUnknownOption(RpcReply)

const LIMITS_ID = 2
const codexRequests = [
  {
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "juggler", title: null, version: pkg.version }, capabilities: null },
  },
  { method: "initialized" },
  { id: LIMITS_ID, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } },
]

const codexWindow = (window: CodexWindow | undefined) =>
  window
    ? new UsageWindow({ pct: window.usedPercent, resetsAt: window.resetsAt ? window.resetsAt * 1000 : null })
    : null

// A window without a duration follows the older convention: primary 5-hour, secondary weekly.
const isSession = (window: NonNullable<CodexWindow>, i: number) =>
  window.windowDurationMins == null ? i === 0 : window.windowDurationMins <= DAY_MINUTES

// The rateLimits bucket is the plan's own limit. Other buckets meter single models whose ids share
// the gpt family, so they cannot be told apart by family and are not routed.
export const codexUsage = (limits: CodexLimits, at: number): Usage => {
  const windows = [limits.rateLimits.primary, limits.rateLimits.secondary].filter(Predicate.isNotNullish)
  const session = windows.find(isSession)
  const weekly = windows.find((window, i) => !isSession(window, i))
  const full = windows.some((window) => window.usedPercent >= 100)
  return new Usage({
    at,
    session: codexWindow(session),
    weekly: codexWindow(weekly),
    models: {},
    // A refusal with every window below 100% is some other block, such as a spend control.
    locked: limits.ordinaryUsageAllowed === false && !full,
  })
}

// agy: `agy usage --json` prints the account's groups. Each group is a set of models with its own
// weekly and 5-hour window, so its windows are kept per family. It prints a plain sentence, not
// JSON, when nobody is signed in.

const AgyBucket = Schema.Struct({
  window: Schema.String,
  remaining_fraction: Schema.optional(Schema.NullOr(Schema.Number)),
  reset_time: Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString)),
})

const AgyGroup = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  buckets: Schema.Array(AgyBucket),
})
type AgyGroup = typeof AgyGroup.Type

const AgyOutput = Schema.fromJsonString(
  Schema.Struct({ command: Schema.Struct({ data: Schema.Struct({ groups: Schema.Array(AgyGroup) }) }) }),
)
const decodeAgy = Schema.decodeUnknownOption(AgyOutput)

// "Models within this group: Gemini 4 Neon, Claude Opus 5.5" names the group's models.
const groupFamilies = (group: AgyGroup): ReadonlyArray<string> => {
  const listed = (group.description ?? "").split(":").at(-1) ?? ""
  const named = [group.name, ...listed.split(",")].flatMap((name) => familyOf(name.trim()) ?? [])
  return [...new Set(named)].filter((family) => knownFamilies.includes(family))
}

// A missing remaining_fraction is read as none left, the protobuf default it would be omitted for.
// A family in two groups keeps the fuller window.
export const agyUsage = (groups: ReadonlyArray<AgyGroup>, at: number): Usage => {
  const models: Record<string, UsageWindow> = {}
  const sessions: Record<string, UsageWindow> = {}
  for (const group of groups) {
    for (const bucket of group.buckets) {
      const slot = bucket.window === "weekly" ? models : bucket.window === "5h" ? sessions : null
      if (slot === null) continue
      const window = new UsageWindow({
        pct: Math.round((1 - (bucket.remaining_fraction ?? 0)) * 1000) / 10,
        resetsAt: bucket.reset_time ? DateTime.toEpochMillis(bucket.reset_time) : null,
      })
      for (const family of groupFamilies(group)) {
        if ((slot[family]?.pct ?? -1) < window.pct) slot[family] = window
      }
    }
  }
  return new Usage({ at, session: null, weekly: null, models, sessions, locked: false })
}

// A signed-out agy prints a sentence on stderr instead of JSON on stdout.
export const parseAgy = (stdout: string, stderr: string, at: number): Reading =>
  Option.match(decodeAgy(stdout), {
    onSome: ({ command }) => agyUsage(command.data.groups, at),
    onNone: () =>
      /sign(ed|ing)? in/i.test(`${stdout}\n${stderr}`)
        ? failed(at, "signed_out", "not signed in")
        : failed(at, "bad_response", "unexpected agy usage output"),
  })

export const codexReading = (line: string, at: number): Reading | null =>
  Option.match(decodeReply(line), {
    onNone: () => null,
    onSome: (reply) => {
      if (reply.id !== LIMITS_ID) return null
      if (reply.error !== undefined) {
        return /authentication|sign in|log ?in/i.test(reply.error.message ?? "")
          ? failed(at, "signed_out", "not signed in")
          : failed(at, "http_error", `codex error ${reply.error.code ?? "?"}`)
      }
      return Option.match(decodeCodexLimits(reply.result), {
        onSome: (limits) => codexUsage(limits, at),
        onNone: () => failed(at, "bad_response", "unexpected rate limit shape"),
      })
    },
  })

const notStarted = (command: string, at: number) => failed(at, "unavailable", `could not start ${command}`)

export const probeCodex = Effect.fnUntraced(function* (
  account: Account,
  command: string,
  home: string,
  at: number,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const input = Stream.make(...codexRequests.map((request) => `${JSON.stringify(request)}\n`)).pipe(
    Stream.encodeText,
  )
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, ["app-server"], {
          env: dirEnv(account, home),
          extendEnv: true,
          stdin: { stream: input, endOnDone: false },
          stderr: "ignore",
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      const reply = yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.map((line) => codexReading(line, at)),
        Stream.filter(Predicate.isNotNull),
        Stream.runHead,
      )
      return Option.getOrElse(reply, () =>
        failed(at, "bad_response", "codex app-server closed without an answer"),
      )
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.succeed(failed(at, "network", "no answer from codex within 30 s")),
    }),
    Effect.catchTag("PlatformError", () => Effect.succeed(notStarted(command, at))),
  )
})

const text = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.mkString(Stream.decodeText(stream))

export const probeAgy = Effect.fnUntraced(function* (
  account: Account,
  command: string,
  home: string,
  at: number,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(command, ["usage", "--json"], {
          env: dirEnv(account, home),
          extendEnv: true,
          stdin: "ignore",
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      const [stdout, stderr] = yield* Effect.all([text(handle.stdout), text(handle.stderr)], {
        concurrency: 2,
      })
      return parseAgy(stdout, stderr, at)
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.succeed(failed(at, "network", "no answer from agy within 30 s")),
    }),
    Effect.catchTag("PlatformError", () => Effect.succeed(notStarted(command, at))),
  )
})
