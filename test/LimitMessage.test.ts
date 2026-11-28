import { describe, expect, it } from "@effect/vitest"
import { DateTime, Option } from "effect"
import { classifyLog, limitKind, parseStatedReset } from "#limits/LimitMessage.ts"

const ms = (iso: string) => DateTime.toEpochMillis(DateTime.makeUnsafe(iso))
const lines = (...rows: ReadonlyArray<string>) => rows.join("\n")
const MODEL_ISSUE =
  "There's an issue with the selected model (opus-9). It may not exist or you may not have access to it."
const filler = (chars: number) => `${"working on it ".repeat(Math.ceil(chars / 14)).slice(0, chars)}\n`

describe("classifyLog", () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly text: string
    readonly seconds: number
    readonly expected: ReturnType<typeof classifyLog>
  }> = [
    {
      name: "a long session that ended on a limit",
      text: lines("started", "did things", "You've hit your limit · resets 3pm (Europe/Berlin)"),
      seconds: 5000,
      expected: { kind: "limit", line: "You've hit your limit · resets 3pm (Europe/Berlin)" },
    },
    {
      name: "a curly apostrophe and a scoped limit",
      text: lines("started", "You’ve hit your weekly limit"),
      seconds: 5000,
      expected: { kind: "limit", line: "You’ve hit your weekly limit" },
    },
    {
      name: "two words before limit",
      text: "You've hit your Opus weekly limit\n",
      seconds: 5000,
      expected: { kind: "limit", line: "You've hit your Opus weekly limit" },
    },
    {
      name: "three words before limit are not a limit message",
      text: "You've hit your very own personal limit\n",
      seconds: 5000,
      expected: { kind: "none", line: null },
    },
    {
      name: "out of usage credits",
      text: "You're out of usage credits\n",
      seconds: 5000,
      expected: { kind: "limit", line: "You're out of usage credits" },
    },
    {
      name: "out of extra usage",
      text: "You're out of extra usage\n",
      seconds: 5000,
      expected: { kind: "limit", line: "You're out of extra usage" },
    },
    {
      name: "the legacy limit line",
      text: "Claude AI usage limit reached|1800000000\n",
      seconds: 5000,
      expected: { kind: "limit", line: "Claude AI usage limit reached|1800000000" },
    },
    {
      name: "case does not matter",
      text: "YOU'VE HIT YOUR LIMIT\n",
      seconds: 5000,
      expected: { kind: "limit", line: "YOU'VE HIT YOUR LIMIT" },
    },
    {
      name: "trailing blank lines and CRLF endings",
      text: "started\r\nYou've hit your limit\r\n\r\n   \r\n",
      seconds: 5000,
      expected: { kind: "limit", line: "You've hit your limit" },
    },
    {
      name: "NUL bytes are dropped",
      text: "started\nYou've hit\0 your limit\n",
      seconds: 5000,
      expected: { kind: "limit", line: "You've hit your limit" },
    },
    {
      name: "a quoted limit message is not a whole line",
      text: lines("the docs say: You've hit your limit", "> You've hit your limit", "done"),
      seconds: 10,
      expected: { kind: "none", line: null },
    },
    {
      name: "a limit in the head of a short session",
      text: lines("You've hit your 5-hour limit", "retrying", "done"),
      seconds: 599,
      expected: { kind: "limit", line: "You've hit your 5-hour limit" },
    },
    {
      name: "a limit in the head of a long session that kept working",
      text: lines("You've hit your 5-hour limit", "retrying", "done"),
      seconds: 600,
      expected: { kind: "none", line: null },
    },
    {
      name: "the first limit line in the head wins",
      text: lines("You've hit your weekly limit", "You're out of usage credits", "done"),
      seconds: 10,
      expected: { kind: "limit", line: "You've hit your weekly limit" },
    },
    {
      name: "a limit past the head that is not the last line",
      text: `${filler(5000)}You've hit your limit\n${filler(100)}`,
      seconds: 10,
      expected: { kind: "none", line: null },
    },
    {
      name: "the selected model issue in a fast session",
      text: lines(MODEL_ISSUE, "exiting"),
      seconds: 179,
      expected: { kind: "config", line: MODEL_ISSUE },
    },
    {
      name: "a model issue in a session that was not fast",
      text: lines(MODEL_ISSUE, "exiting"),
      seconds: 180,
      expected: { kind: "none", line: null },
    },
    {
      name: "a model issue after long output",
      text: `${filler(6000)}${MODEL_ISSUE}\nbye\n`,
      seconds: 5,
      expected: { kind: "config", line: MODEL_ISSUE },
    },
    {
      name: "a model issue between the head and the tail",
      text: `${filler(5000)}${MODEL_ISSUE}\n${filler(5000)}`,
      seconds: 5,
      expected: { kind: "none", line: null },
    },
    {
      name: "a quoted model issue is not a whole line",
      text: lines(`> ${MODEL_ISSUE}`, "exiting"),
      seconds: 5,
      expected: { kind: "none", line: null },
    },
    {
      name: "a limit outranks a model issue",
      text: lines(MODEL_ISSUE, "You've hit your limit"),
      seconds: 5,
      expected: { kind: "limit", line: "You've hit your limit" },
    },
    {
      name: "an unusable duration counts as zero",
      text: lines("You've hit your limit", "done"),
      seconds: Number.NaN,
      expected: { kind: "limit", line: "You've hit your limit" },
    },
    { name: "an empty log", text: "", seconds: 0, expected: { kind: "none", line: null } },
  ]

  it.each(cases)("$name", (c) => {
    expect(classifyLog(c.text, c.seconds)).toEqual(c.expected)
  })

  it("cuts the reported line to 300 characters", () => {
    const result = classifyLog(`You've hit your limit ${"x".repeat(400)}\n`, 0)
    expect(result.kind).toBe("limit")
    expect(result.line).toHaveLength(300)
  })
})

describe("limitKind", () => {
  const cases: ReadonlyArray<readonly [string, ReturnType<typeof limitKind>]> = [
    ["You've hit your weekly limit", "weekly"],
    ["You've hit your Opus week limit", "weekly"],
    ["You've hit your 5-hour limit", "five_hour"],
    ["You've hit your session limit", "five_hour"],
    ["You're out of extra usage credits", "credits"],
    ["You've hit your limit · resets 3pm", "limit"],
    ["Claude AI usage limit reached|1800000000", "limit"],
    ["", "limit"],
  ]
  for (const [message, kind] of cases) {
    it(`${JSON.stringify(message)} is ${kind}`, () => {
      expect(limitKind(message)).toBe(kind)
    })
  }
})

describe("parseStatedReset", () => {
  // 13:00 in Berlin (CET, UTC+1), 07:00 in New York (EST, UTC-5).
  const NOW = ms("2026-11-15T12:00:00Z")

  const cases: ReadonlyArray<{
    readonly name: string
    readonly message: string
    readonly now?: number
    readonly timeZone?: string
    readonly expected: string | null
  }> = [
    {
      name: "dated",
      message: "You've hit your weekly limit · resets Nov 16, 3am (Europe/Berlin)",
      expected: "2026-11-16T02:00:00Z",
    },
    {
      name: "dated with at and minutes",
      message: "resets Nov 16 at 3:30am (Europe/Berlin)",
      expected: "2026-11-16T02:30:00Z",
    },
    {
      name: "dated with a full month and ordinal",
      message: "resets November 16th, 3pm (Europe/Berlin)",
      expected: "2026-11-16T14:00:00Z",
    },
    {
      name: "dated with an abbreviation dot",
      message: "resets Nov. 17, 9am (UTC)",
      expected: "2026-11-17T09:00:00Z",
    },
    { name: "dated over eight days ahead", message: "resets Nov 30, 3am (Europe/Berlin)", expected: null },
    { name: "dated earlier today", message: "resets Nov 15, 1am (UTC)", expected: null },
    { name: "dated over a day ago reads as next year", message: "resets Nov 10, 3am (UTC)", expected: null },
    {
      name: "dated across the year end",
      message: "resets Jan 2, 9am (UTC)",
      now: ms("2026-12-30T12:00:00Z"),
      expected: "2027-01-02T09:00:00Z",
    },
    {
      name: "an impossible date",
      message: "resets Feb 30, 3am (UTC)",
      now: ms("2027-02-27T12:00:00Z"),
      expected: null,
    },
    { name: "an unknown month", message: "resets Foo 16, 3am (UTC)", expected: null },
    {
      name: "time only",
      message: "You've hit your limit · resets 3pm (Europe/Berlin)",
      expected: "2026-11-15T14:00:00Z",
    },
    { name: "time only, 24-hour", message: "resets 14:30 (Europe/Berlin)", expected: "2026-11-15T13:30:00Z" },
    {
      name: "time only at 12am is midnight",
      message: "resets 12am (UTC)",
      now: ms("2026-11-15T20:00:00Z"),
      expected: "2026-11-16T00:00:00Z",
    },
    {
      name: "time only rolls over to tomorrow",
      message: "resets 1am (UTC)",
      now: ms("2026-11-15T22:00:00Z"),
      expected: "2026-11-16T01:00:00Z",
    },
    { name: "time only more than 6 hours away", message: "resets 8pm (Europe/Berlin)", expected: null },
    { name: "time only that just passed", message: "resets 12:30pm (Europe/Berlin)", expected: null },
    { name: "UTC", message: "resets 1pm (UTC)", expected: "2026-11-15T13:00:00Z" },
    {
      name: "the zone is case-insensitive",
      message: "resets 3pm (europe/berlin)",
      expected: "2026-11-15T14:00:00Z",
    },
    {
      name: "the given zone when the message names none",
      message: "resets 9am",
      timeZone: "America/New_York",
      expected: "2026-11-15T14:00:00Z",
    },
    { name: "the same words in another zone", message: "resets 9am", timeZone: "UTC", expected: null },
    {
      name: "the message's zone beats the given one",
      message: "resets 3pm (Europe/Berlin)",
      timeZone: "America/New_York",
      expected: "2026-11-15T14:00:00Z",
    },
    {
      name: "an unknown zone falls back to the given one",
      message: "resets 3pm (Mars/Olympus)",
      timeZone: "Europe/Berlin",
      expected: "2026-11-15T14:00:00Z",
    },
    {
      name: "across a daylight saving change",
      message: "resets 3am (Europe/Berlin)",
      now: ms("2026-03-29T00:00:00Z"),
      expected: "2026-03-29T01:00:00Z",
    },
    { name: "a bare hour is not a time", message: "resets 3 (Europe/Berlin)", expected: null },
    { name: "13pm", message: "resets 13pm (UTC)", expected: null },
    { name: "0am", message: "resets 0am (UTC)", expected: null },
    { name: "24:00", message: "resets 24:00 (UTC)", expected: null },
    { name: "a minute over 59", message: "resets 3:75pm (UTC)", expected: null },
    { name: "a relative reset", message: "You've hit your weekly limit · resets in 5 days", expected: null },
    { name: "no reset", message: "You've hit your limit", expected: null },
    {
      name: "legacy epoch",
      message: "Claude AI usage limit reached|1794751200",
      expected: "2026-11-15T14:00:00Z",
    },
    { name: "legacy epoch in the past", message: "Claude AI usage limit reached|1794740400", expected: null },
    {
      name: "legacy epoch over eight days ahead",
      message: "Claude AI usage limit reached|1795478400",
      expected: null,
    },
  ]

  it.each(cases)("$name", (c) => {
    const reset = parseStatedReset(c.message, c.now ?? NOW, c.timeZone ?? "UTC")
    expect(reset).toEqual(c.expected === null ? Option.none() : Option.some(ms(c.expected)))
  })
})
