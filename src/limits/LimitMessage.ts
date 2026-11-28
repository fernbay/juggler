import { DateTime, Option } from "effect"
import { DAY, HOUR } from "#domain/Format.ts"

export type LogClass =
  | { readonly kind: "limit" | "config"; readonly line: string }
  | { readonly kind: "none"; readonly line: null }

export type LimitKind = "weekly" | "five_hour" | "credits" | "limit"

// A session that ran this long and only shows a limit message near its start was rejected once and
// then kept working, so the account was not limited when it ended.
const LONG_SESSION_SECONDS = 600
const FAST_SESSION_SECONDS = 180

const CHUNK = 4096
const MAX_LINE = 300

// Anchored to whole lines so a log that merely quotes one of these messages does not match.
const LIMIT_LINE =
  /^(You['’]ve hit your ([a-z0-9-]+ ){0,2}limit|You['’]re out of (extra usage|usage credits)|Claude AI usage limit reached)/i
const CONFIG_LINE = /^There['’]s an issue with the selected model/i

const linesOf = (text: string): ReadonlyArray<string> => text.split("\n")

const firstMatch = (lines: ReadonlyArray<string>, pattern: RegExp): string | null => {
  const line = lines.find((candidate) => pattern.test(candidate))
  return line === undefined ? null : line.slice(0, MAX_LINE)
}

export const classifyLog = (text: string, seconds: number): LogClass => {
  const clean = text.replace(/[\r\0]/g, "")
  const head = linesOf(clean.slice(0, CHUNK))
  const tail = linesOf(clean.slice(-CHUNK))
  const ran = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const last = tail.findLast((line) => line.trim() !== "")

  const endedOnLimit = last === undefined ? null : firstMatch([last], LIMIT_LINE)
  if (endedOnLimit !== null) return { kind: "limit", line: endedOnLimit }
  if (ran < LONG_SESSION_SECONDS) {
    const early = firstMatch(head, LIMIT_LINE)
    if (early !== null) return { kind: "limit", line: early }
  }
  if (ran < FAST_SESSION_SECONDS) {
    const config = firstMatch([...head, ...tail], CONFIG_LINE)
    if (config !== null) return { kind: "config", line: config }
  }
  return { kind: "none", line: null }
}

export const limitKind = (message: string): LimitKind => {
  const text = message.toLowerCase()
  if (text.includes("week")) return "weekly"
  if (text.includes("5-hour") || text.includes("session")) return "five_hour"
  if (text.includes("credits")) return "credits"
  return "limit"
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

const STATED_RESET =
  /\bresets\s+(?:(?<mon>[A-Za-z]{3})[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<ampm>am|pm)?\s*(?:\((?<zone>[A-Za-z_]+(?:\/[A-Za-z_+-]+)+|UTC)\))?/i

// The legacy "Claude AI usage limit reached|<epoch seconds>" line carries the reset itself.
const LEGACY_EPOCH = /\|(\d{10})\s*$/

interface WallClock {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
}

const atWallClock = (zone: DateTime.TimeZone, wall: WallClock): Option.Option<DateTime.Zoned> =>
  DateTime.makeZoned(
    { ...wall, second: 0, millisecond: 0 },
    { timeZone: zone, adjustForTimeZone: true },
  ).pipe(
    // makeZoned rolls an impossible date such as Feb 30 into the next month.
    Option.filter((zoned) => {
      const parts = DateTime.toParts(zoned)
      return parts.month === wall.month && parts.day === wall.day
    }),
  )

const to24Hour = (hour: number, ampm: string | undefined): number | null => {
  if (ampm === undefined) return hour
  if (hour < 1 || hour > 12) return null
  return (hour % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0)
}

const namedZone = (name: string | undefined): Option.Option<DateTime.TimeZone> =>
  name === undefined ? Option.none() : DateTime.zoneMakeNamed(name)

const zoneFor = (named: string | undefined, fallback: string | undefined): DateTime.TimeZone =>
  namedZone(named).pipe(
    Option.orElse(() => namedZone(fallback)),
    Option.getOrElse(() => DateTime.zoneMakeLocal()),
  )

const plausible = (reset: number, now: number, dated: boolean): boolean =>
  reset > now && reset <= now + 8 * DAY && (dated || reset - now <= 6 * HOUR)

// "resets Nov 16, 3am (Europe/Berlin)" is dated; "resets 3pm (Europe/Berlin)" means the next 3pm and
// is only trusted within 6 hours (one 5-hour window), because a time stated just after it passed
// would read as tomorrow. A message without a zone is read in `timeZone`, else the system zone.
export const parseStatedReset = (
  message: string,
  nowMillis: number,
  timeZone?: string,
): Option.Option<number> => {
  const legacy = LEGACY_EPOCH.exec(message)
  if (legacy?.[1] !== undefined) {
    const reset = Number(legacy[1]) * 1000
    return plausible(reset, nowMillis, true) ? Option.some(reset) : Option.none()
  }

  const groups = STATED_RESET.exec(message)?.groups
  if (groups?.hour === undefined || (groups.ampm === undefined && groups.minute === undefined)) {
    return Option.none()
  }
  const hour = to24Hour(Number(groups.hour), groups.ampm)
  const minute = Number(groups.minute ?? 0)
  if (hour === null || hour > 23 || minute > 59) return Option.none()

  const zone = zoneFor(groups.zone, timeZone)
  const now = DateTime.toParts(DateTime.makeZonedUnsafe(nowMillis, { timeZone: zone }))
  const dated = groups.mon !== undefined

  const reset = dated
    ? datedReset(zone, now.year, groups.mon, Number(groups.day), hour, minute, nowMillis)
    : nextOccurrence(zone, { ...now, hour, minute }, nowMillis)

  return reset.pipe(
    Option.map(DateTime.toEpochMillis),
    Option.filter((millis) => plausible(millis, nowMillis, dated)),
  )
}

const datedReset = (
  zone: DateTime.TimeZone,
  year: number,
  monthName: string | undefined,
  day: number,
  hour: number,
  minute: number,
  nowMillis: number,
): Option.Option<DateTime.Zoned> => {
  const month = MONTHS.indexOf((monthName ?? "").toLowerCase()) + 1
  if (month === 0) return Option.none()
  return atWallClock(zone, { year, month, day, hour, minute }).pipe(
    // A date well behind now is next year's ("resets Jan 2" seen on Dec 30).
    Option.flatMap((reset) =>
      DateTime.toEpochMillis(reset) < nowMillis - DAY
        ? atWallClock(zone, { year: year + 1, month, day, hour, minute })
        : Option.some(reset),
    ),
  )
}

const nextOccurrence = (
  zone: DateTime.TimeZone,
  wall: WallClock,
  nowMillis: number,
): Option.Option<DateTime.Zoned> =>
  atWallClock(zone, wall).pipe(
    Option.map((reset) =>
      DateTime.toEpochMillis(reset) <= nowMillis ? DateTime.add(reset, { days: 1 }) : reset,
    ),
  )
