import { describe, expect, it } from "@effect/vitest"
import { HOUR, MINUTE, pct, shellQuote, span } from "#domain/Format.ts"

describe("span", () => {
  it.each([
    [0, "<1m"],
    [29_000, "<1m"],
    [45 * MINUTE, "45m"],
    [HOUR, "1h"],
    [90 * MINUTE, "1h30m"],
    [2 * HOUR + 59 * MINUTE, "2h59m"],
    [3 * HOUR, "3h"],
    [36 * HOUR, "36h"],
    [72 * HOUR, "3d"],
    [-HOUR, "<1m"],
  ])("%i ms is %s", (millis, text) => {
    expect(span(millis)).toBe(text)
  })
})

describe("pct", () => {
  it("rounds to whole percent", () => {
    expect([pct(0.4), pct(63.5), pct(100)]).toEqual(["0%", "64%", "100%"])
  })
})

describe("shellQuote", () => {
  it.each([
    ["/usr/bin/node", "/usr/bin/node"],
    ["a b", "'a b'"],
    ["it's", `'it'\\''s'`],
    ["$HOME", "'$HOME'"],
    ["", "''"],
  ])("%s", (arg, quoted) => {
    expect(shellQuote(arg)).toBe(quoted)
  })
})
