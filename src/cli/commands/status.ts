import { Console, Effect, Option, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { EpochMillis, type JugglerConfig, type SessionRecord, type UsageWindow } from "#domain/Domain.ts"
import * as Layers from "#cli/Layers.ts"
import { DAY, pct, span } from "#domain/Format.ts"
import { jsonFlag, plural, printJson, table } from "#cli/Output.ts"
import { AccountStatus, Status, statusOf } from "#routing/Status.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { routeInput } from "#services/RouteInput.ts"
import { StateStore, withReading } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

const AccountReport = Schema.Struct({
  ...AccountStatus.fields,
  tokenExpiresAt: Schema.NullOr(EpochMillis),
  signInExpiresAt: Schema.NullOr(EpochMillis),
})
type AccountReport = typeof AccountReport.Type

const SessionSummary = Schema.Struct({
  account: Schema.String,
  sessions: Schema.Int,
  seconds: Schema.Number,
  failed: Schema.Int,
})
type SessionSummary = typeof SessionSummary.Type

const StatusReport = Schema.Struct({
  ...Status.fields,
  accounts: Schema.Array(AccountReport),
  sessions: Schema.Array(SessionSummary),
})
type StatusReport = typeof StatusReport.Type

// The usage client is built only here, so a plain status never depends on JUGGLER_USAGE_URL.
const refresh = Effect.fnUntraced(function* (config: JugglerConfig) {
  const credentials = yield* Credentials
  const usage = yield* UsageApi
  const store = yield* StateStore
  const accounts = yield* Effect.filter(
    config.accounts.filter((account) => account.enabled),
    (account) => credentials.exists(account),
  )
  yield* Console.error(`juggler: probing ${plural(accounts.length, "account")}`)
  const readings = yield* Effect.forEach(
    accounts,
    (account) =>
      Effect.map(usage.probe(account, config.commands), (reading) => [account.name, reading] as const),
    { concurrency: "unbounded" },
  )
  for (const [name, reading] of readings) yield* store.appendSample(name, reading)
  const staleMillis = config.staleAfter * 1000
  yield* store.update((state) =>
    readings.reduce((next, [name, reading]) => withReading(next, name, reading, staleMillis), state),
  )
}, Effect.provide(UsageApi.layer))

const summarise = (records: ReadonlyArray<SessionRecord>): Array<SessionSummary> => {
  const byAccount = new Map<string, SessionSummary>()
  for (const record of records) {
    const sum = byAccount.get(record.account) ?? {
      account: record.account,
      sessions: 0,
      seconds: 0,
      failed: 0,
    }
    byAccount.set(record.account, {
      account: record.account,
      sessions: sum.sessions + 1,
      seconds: sum.seconds + record.seconds,
      failed: sum.failed + (record.exitCode === 0 ? 0 : 1),
    })
  }
  return [...byAccount.values()]
}

const build = Effect.gen(function* () {
  const credentials = yield* Credentials
  const store = yield* StateStore
  const input = yield* routeInput
  const status = statusOf(input)
  const accounts = yield* Effect.forEach(status.accounts, (row) => {
    const account = input.config.accounts.find((candidate) => candidate.name === row.name)
    const token = account === undefined ? Effect.succeedNone : Effect.option(credentials.read(account))
    return Effect.map(token, (found) => ({
      ...row,
      tokenExpiresAt: Option.match(found, { onNone: () => null, onSome: (t) => t.expiresAt }),
      signInExpiresAt: Option.match(found, { onNone: () => null, onSome: (t) => t.refreshExpiresAt }),
    }))
  })
  const sessions = summarise(yield* store.sessions(input.now - DAY))
  return { ...status, accounts, sessions } satisfies StatusReport
})

const windowCell = (window: UsageWindow | null | undefined, now: number): string => {
  if (window === null || window === undefined) return "-"
  const reset = window.resetsAt !== null && window.resetsAt > now ? ` ${span(window.resetsAt - now)}` : ""
  return `${pct(window.pct)}${reset}`
}

const leftCell = (at: number | null, now: number): string => {
  if (at === null) return "-"
  return at > now ? span(at - now) : "expired"
}

const daemonLine = (age: number | null): string =>
  age === null
    ? "no probe yet; start the daemon with juggler service install"
    : `last probe ${span(age * 1000)} ago`

const sessionsLine = (sessions: ReadonlyArray<SessionSummary>): string =>
  sessions.length === 0
    ? "no sessions through juggler run"
    : sessions
        .map((s) => {
          const failed = s.failed === 0 ? "" : `, ${s.failed} failed`
          return `${s.account} ${plural(s.sessions, "session")} ${span(s.seconds * 1000)}${failed}`
        })
        .join("; ")

const renderStatus = (report: StatusReport): string => {
  const now = report.at
  const keys = (windows: (a: AccountReport) => object) =>
    [...new Set(report.accounts.flatMap((a) => Object.keys(windows(a))))].toSorted()
  const families = keys((a) => a.models)
  const sessionFamilies = keys((a) => a.sessions)
  const providers = report.accounts.some((a) => a.provider !== "claude")
  const rows = report.accounts.map((a) => [
    a.name,
    ...(providers ? [a.provider] : []),
    a.open ? pct(a.share) : "-",
    windowCell(a.session, now),
    windowCell(a.weekly, now),
    ...families.map((family) => windowCell(a.models[family], now)),
    ...sessionFamilies.map((family) => windowCell(a.sessions[family], now)),
    leftCell(a.tokenExpiresAt, now),
    leftCell(a.signInExpiresAt, now),
    a.why,
  ])
  const head = [
    "account",
    ...(providers ? ["provider"] : []),
    "share",
    "5h",
    "week",
    ...families,
    ...sessionFamilies.map((family) => `${family} 5h`),
    "token",
    "sign-in",
    "state",
  ]
  const footer = table([
    ["daemon", daemonLine(report.daemonAgeSeconds)],
    ["24h", sessionsLine(report.sessions)],
  ])
  return rows.length === 0
    ? `no accounts; add one with juggler account add <name>\n\n${footer}`
    : `${table([head, ...rows])}\n\n${footer}`
}

export const status = Command.make(
  "status",
  {
    refresh: Flag.Boolean("refresh").pipe(
      Flag.withDescription("Probe every account now instead of using the daemon's last readings"),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.status")(function* (input) {
    if (input.refresh) yield* refresh(yield* (yield* ConfigStore).load)
    const report = yield* build
    yield* input.json ? printJson(StatusReport, report) : Console.log(renderStatus(report))
  }),
).pipe(
  Command.withShortDescription("Every account's usage, state and share"),
  Command.withDescription(
    "Every account's 5-hour, weekly and model windows (percent used, time to reset), whether it " +
      "takes new sessions and why, its share of its provider's sessions, a Claude login's token and " +
      "sign-in time left, the daemon's last probe and the last 24 hours of juggler run sessions.",
  ),
  Command.provide(Layers.routing),
)
