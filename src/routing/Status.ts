import { Predicate, Schema } from "effect"
import { EpochMillis, Marker, ProbeFailureReason, UsageWindow, type Verdict } from "#domain/Domain.ts"
import { stamp } from "#domain/Format.ts"
import { type RouteInput, verdicts } from "#routing/Router.ts"

export const AccountStatus = Schema.Struct({
  name: Schema.String,
  open: Schema.Boolean,
  unknown: Schema.Boolean,
  share: Schema.Number.annotate({ description: "Percent of new sessions this account would take now" }),
  why: Schema.String,
  readingAt: Schema.NullOr(EpochMillis),
  probeFailure: Schema.NullOr(ProbeFailureReason),
  session: Schema.NullOr(UsageWindow),
  weekly: Schema.NullOr(UsageWindow),
  models: Schema.Record(Schema.String, UsageWindow),
  markers: Schema.Array(Marker).annotate({ description: "Active limits recorded with juggler limited" }),
})
export type AccountStatus = typeof AccountStatus.Type

export const Status = Schema.Struct({
  at: EpochMillis,
  daemonAgeSeconds: Schema.NullOr(Schema.Number),
  accounts: Schema.Array(AccountStatus),
})
export type Status = typeof Status.Type

const sharesOf = (all: ReadonlyArray<Verdict>): ReadonlyMap<string, number> => {
  const total = all.reduce((sum, verdict) => sum + verdict.weight, 0)
  return new Map(
    all.map((verdict) => [verdict.account, total > 0 ? Math.round((verdict.weight / total) * 1000) / 10 : 0]),
  )
}

// Verdicts here are for a session that names no model, so a limit on one family would not show in them.
const whyWith = (why: string, markers: ReadonlyArray<Marker>): string =>
  [
    why,
    ...markers.flatMap((marker) =>
      marker.family === null ? [] : [`${marker.family} limited until ${stamp(marker.until)}`],
    ),
  ].join("; ")

export const statusOf = (input: RouteInput): Status => {
  const all = verdicts(input, null)
  const shares = sharesOf(all)
  return {
    at: input.now,
    daemonAgeSeconds:
      input.state.tickedAt === null
        ? null
        : Math.max(0, Math.round((input.now - input.state.tickedAt) / 1000)),
    accounts: all.map((verdict) => {
      const reading = input.state.readings[verdict.account]
      const usage = Predicate.isTagged(reading, "Usage") ? reading : null
      const markers = input.markers.filter(
        (marker) => marker.account === verdict.account && marker.until > input.now,
      )
      return {
        name: verdict.account,
        open: verdict.open,
        unknown: verdict.unknown,
        share: shares.get(verdict.account) ?? 0,
        why: whyWith(verdict.why, markers),
        readingAt: reading?.at ?? null,
        probeFailure: Predicate.isTagged(reading, "ProbeFailed") ? reading.reason : null,
        session: usage?.session ?? null,
        weekly: usage?.weekly ?? null,
        models: usage?.models ?? {},
        markers,
      }
    }),
  }
}
