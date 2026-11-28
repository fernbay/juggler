import { describe, expect, it } from "@effect/vitest"
import { Ceilings, ModelRule, ProbeFailed } from "#domain/Domain.ts"
import { HOUR, MINUTE, stamp } from "#domain/Format.ts"
import { account, NOW, only, usage, verdictOf, window } from "#test/support/Router.ts"

describe("verdicts: gates", () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly setup: Parameters<typeof only>[0]
    readonly family: string | null
    readonly open: boolean
    readonly unknown?: boolean
    readonly weight: number
    readonly why: string
  }> = [
    { name: "no reading", setup: {}, family: null, open: true, unknown: true, weight: 1, why: "no reading" },
    {
      name: "failed probe",
      setup: { readings: { work: new ProbeFailed({ at: NOW, reason: "network", detail: "timeout" }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "probe failed: network",
    },
    {
      name: "stale reading",
      setup: { readings: { work: usage({ at: NOW - 900_001, weekly: window(99) }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "reading is stale",
    },
    {
      name: "stale reading at the weekly ceiling with its reset ahead",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, weekly: window(100, 72) }) } },
      family: null,
      open: false,
      weight: 0,
      why: `weekly at 100% until ${stamp(NOW + 72 * HOUR)} (last reading 40m ago)`,
    },
    {
      name: "stale reading at the weekly ceiling whose reset has passed",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, weekly: window(100, -1) }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "reading is stale",
    },
    {
      name: "stale reading at the weekly ceiling without a reset",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, weekly: window(100, null) }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "reading is stale",
    },
    {
      name: "stale reading at the 5-hour ceiling with its reset ahead",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, session: window(96, 2) }) } },
      family: null,
      open: false,
      weight: 0,
      why: "5-hour at 96% until",
    },
    {
      name: "stale reading at the model ceiling with its reset ahead",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, models: { opus: window(95, 30) } }) } },
      family: "opus",
      open: false,
      weight: 0,
      why: "opus weekly at 95% until",
    },
    {
      name: "stale reading at the model ceiling of another family",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, models: { opus: window(95, 30) } }) } },
      family: "sonnet",
      open: true,
      unknown: true,
      weight: 1,
      why: "reading is stale",
    },
    {
      name: "stale locked reading",
      setup: { readings: { work: usage({ at: NOW - 40 * MINUTE, locked: true }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "reading is stale",
    },
    {
      name: "failed probe after a reading at the weekly ceiling with its reset ahead",
      setup: {
        readings: { work: new ProbeFailed({ at: NOW, reason: "network", detail: "timeout" }) },
        lastUsage: { work: usage({ at: NOW - 2 * HOUR, weekly: window(100, 72) }) },
      },
      family: null,
      open: false,
      weight: 0,
      why: "weekly at 100% until",
    },
    {
      name: "failed probe after a reading under the ceilings",
      setup: {
        readings: { work: new ProbeFailed({ at: NOW, reason: "unauthorized", detail: "http 401" }) },
        lastUsage: { work: usage({ at: NOW - 2 * HOUR, weekly: window(90, 72) }) },
      },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "probe failed: unauthorized",
    },
    {
      name: "failed probe with an expired sign-in, after a good reading",
      setup: {
        readings: { work: new ProbeFailed({ at: NOW, reason: "signed_out", detail: "sign-in expired" }) },
        lastUsage: { work: usage({ at: NOW - 2 * HOUR, weekly: window(10, 72) }) },
      },
      family: null,
      open: false,
      weight: 0,
      why: "sign-in expired; run /login",
    },
    {
      name: "failed probe with a login that does not decode",
      setup: {
        readings: {
          work: new ProbeFailed({
            at: NOW,
            reason: "no_credentials",
            detail: "the stored login is not in the expected format",
          }),
        },
      },
      family: null,
      open: false,
      weight: 0,
      why: "login unreadable",
    },
    {
      name: "failed probe of a lapsed token that a session can refresh",
      setup: { readings: { work: new ProbeFailed({ at: NOW, reason: "unauthorized", detail: "http 401" }) } },
      family: null,
      open: true,
      unknown: true,
      weight: 1,
      why: "probe failed: unauthorized, average share",
    },
    {
      name: "reading exactly staleAfter old is fresh",
      setup: { readings: { work: usage({ at: NOW - 900_000, weekly: window(100) }) } },
      family: null,
      open: false,
      weight: 0,
      why: "weekly at 100%",
    },
    {
      name: "locked",
      setup: { readings: { work: usage({ locked: true }) } },
      family: null,
      open: false,
      weight: 0,
      why: "locked",
    },
    {
      name: "5-hour at the ceiling with a future reset",
      setup: { readings: { work: usage({ session: window(95, 2) }) } },
      family: null,
      open: false,
      weight: 0,
      why: "5-hour at 95% (ceiling 95%)",
    },
    {
      name: "5-hour at the ceiling whose reset has passed",
      setup: { readings: { work: usage({ session: window(99, -1) }) } },
      family: null,
      open: true,
      weight: 0.5,
      why: "halved",
    },
    {
      name: "5-hour at the ceiling without a reset",
      setup: { readings: { work: usage({ session: window(99, null) }) } },
      family: null,
      open: true,
      weight: 0.5,
      why: "halved",
    },
    {
      name: "per-account 5-hour ceiling",
      setup: {
        account: account("work", { ceilings: new Ceilings({ ...Ceilings.defaults, session: 50 }) }),
        readings: { work: usage({ session: window(60, 2) }) },
      },
      family: null,
      open: false,
      weight: 0,
      why: "5-hour at 60% (ceiling 50%)",
    },
    {
      name: "weekly full",
      setup: { readings: { work: usage({ weekly: window(100) }) } },
      family: null,
      open: false,
      weight: 0,
      why: "weekly at 100% (ceiling 100%)",
    },
    {
      name: "per-account weekly ceiling",
      setup: {
        account: account("work", { ceilings: new Ceilings({ ...Ceilings.defaults, weekly: 80 }) }),
        readings: { work: usage({ weekly: window(80) }) },
      },
      family: null,
      open: false,
      weight: 0,
      why: "weekly at 80% (ceiling 80%)",
    },
    {
      name: "weekly rate is headroom per hour to reset",
      setup: { readings: { work: usage({ weekly: window(40, 60) }) } },
      family: null,
      open: true,
      weight: 1,
      why: "open, 1%/h",
    },
    {
      name: "weekly rate under a per-account ceiling",
      setup: {
        account: account("work", { ceilings: new Ceilings({ ...Ceilings.defaults, weekly: 70 }) }),
        readings: { work: usage({ weekly: window(40, 10) }) },
      },
      family: null,
      open: true,
      weight: 3,
      why: "open, 3%/h",
    },
    {
      name: "weekly without a reset counts one hour",
      setup: { readings: { work: usage({ weekly: window(90, null) }) } },
      family: null,
      open: true,
      weight: 10,
      why: "open",
    },
    {
      name: "weekly reset under 15 minutes away is clamped",
      setup: { readings: { work: usage({ weekly: window(99, 0.01) }) } },
      family: null,
      open: true,
      weight: 4,
      why: "open",
    },
    {
      name: "no windows",
      setup: { readings: { work: usage() } },
      family: null,
      open: true,
      weight: 1,
      why: "open",
    },
    {
      name: "model window at the default model ceiling",
      setup: { readings: { work: usage({ models: { opus: window(95) } }) } },
      family: "opus",
      open: false,
      weight: 0,
      why: "opus weekly at 95% (ceiling 95%)",
    },
    {
      name: "model window under a per-model maxPct",
      setup: {
        models: { opus: new ModelRule({ maxPct: 50, deny: false }) },
        readings: { work: usage({ models: { opus: window(55) } }) },
      },
      family: "opus",
      open: false,
      weight: 0,
      why: "opus weekly at 55% (ceiling 50%)",
    },
    {
      name: "per-account model ceiling",
      setup: {
        account: account("work", { ceilings: new Ceilings({ ...Ceilings.defaults, model: 60 }) }),
        readings: { work: usage({ models: { opus: window(61) } }) },
      },
      family: "opus",
      open: false,
      weight: 0,
      why: "ceiling 60%",
    },
    {
      name: "model window tightens the weekly rate",
      setup: { readings: { work: usage({ weekly: window(10, 10), models: { opus: window(85, 20) } }) } },
      family: "opus",
      open: true,
      weight: 0.5,
      why: "open, 0.5%/h",
    },
    {
      name: "model window of another family is ignored",
      setup: { readings: { work: usage({ models: { opus: window(99) } }) } },
      family: "sonnet",
      open: true,
      weight: 1,
      why: "open",
    },
    {
      name: "model window is ignored when the caller does not care",
      setup: { readings: { work: usage({ models: { opus: window(99) } }) } },
      family: null,
      open: true,
      weight: 1,
      why: "open",
    },
    {
      name: "slow session halves the rate",
      setup: { readings: { work: usage({ session: window(80, 2), weekly: window(40, 60) }) } },
      family: null,
      open: true,
      weight: 0.5,
      why: "open, 0.5%/h (halved: 5-hour at 80%)",
    },
    {
      name: "account weight scales the rate",
      setup: {
        account: account("work", { weight: 3 }),
        readings: { work: usage({ weekly: window(40, 60) }) },
      },
      family: null,
      open: true,
      weight: 3,
      why: "open",
    },
    {
      name: "disabled account",
      setup: { account: account("work", { enabled: false }), readings: { work: usage() } },
      family: null,
      open: false,
      weight: 0,
      why: "disabled",
    },
    {
      name: "account without credentials",
      setup: { readings: { work: usage() }, withCredentials: [] },
      family: null,
      open: false,
      weight: 0,
      why: "no credentials",
    },
  ]

  it.each(cases)("$name", (c) => {
    const verdict = verdictOf(only(c.setup), c.family)
    expect(verdict.open).toBe(c.open)
    expect(verdict.unknown).toBe(c.unknown ?? false)
    expect(verdict.why).toContain(c.why)
    expect(verdict.weight).toBeCloseTo(c.weight, 9)
  })
})
