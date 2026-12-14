import { describe, expect, it } from "@effect/vitest"
import { type Marker, ModelRule, ProbeFailed } from "#domain/Domain.ts"
import { HOUR, stamp } from "#domain/Format.ts"
import { type RouteInput, verdicts } from "#routing/Router.ts"
import {
  account,
  config,
  decide,
  four,
  input,
  marker,
  noRoute,
  NOW,
  only,
  usage,
  verdictOf,
  window,
} from "#test/support/Router.ts"

describe("verdicts: markers", () => {
  const cases: ReadonlyArray<{
    readonly name: string
    readonly marker: Marker
    readonly family: string | null
    readonly open: boolean
  }> = [
    {
      name: "an all-models marker closes a family",
      marker: marker("work", null),
      family: "opus",
      open: false,
    },
    {
      name: "an all-models marker closes any model",
      marker: marker("work", null),
      family: null,
      open: false,
    },
    {
      name: "a family marker closes that family",
      marker: marker("work", "opus"),
      family: "opus",
      open: false,
    },
    {
      name: "a family marker leaves another family",
      marker: marker("work", "opus"),
      family: "sonnet",
      open: true,
    },
    { name: "a family marker leaves any model", marker: marker("work", "opus"), family: null, open: true },
    { name: "an expired marker is ignored", marker: marker("work", null, NOW), family: null, open: true },
    {
      name: "another account's marker is ignored",
      marker: marker("personal", null),
      family: null,
      open: true,
    },
  ]

  it.each(cases)("$name", (c) => {
    const verdict = verdictOf(only({ readings: { work: usage() }, markers: [c.marker] }), c.family)
    expect(verdict.open).toBe(c.open)
  })

  it("states the marker's end and reason", () => {
    const verdict = verdictOf(only({ readings: { work: usage() }, markers: [marker("work", null)] }), null)
    expect(verdict.why).toBe(`limited until ${stamp(NOW + HOUR)}: usage limit`)
  })

  it("closes an account whose probe failed", () => {
    const failed = new ProbeFailed({ at: NOW, reason: "network", detail: "timeout" })
    const verdict = verdictOf(only({ readings: { work: failed }, markers: [marker("work", null)] }), null)
    expect(verdict).toMatchObject({ open: false, unknown: false, weight: 0 })
  })
})

describe("verdicts: unknown accounts", () => {
  const three = config({ accounts: [account("a"), account("b"), account("c", { weight: 2 })] })

  it("get the average rate of the known open accounts, times their own weight", () => {
    const routeInput = input({
      config: three,
      readings: { a: usage({ weekly: window(40, 60) }), b: usage({ weekly: window(70, 10) }) },
    })
    expect(verdicts(routeInput, null, "claude").map((v) => v.weight)).toEqual([1, 3, 4])
    expect(verdicts(routeInput, null, "claude")[2]?.why).toBe("no reading, average share")
  })

  it("ignore closed accounts in the average", () => {
    const routeInput = input({
      config: three,
      readings: { a: usage({ weekly: window(40, 60) }), b: usage({ weekly: window(100) }) },
    })
    expect(verdicts(routeInput, null, "claude").map((v) => v.weight)).toEqual([1, 0, 2])
  })

  it("get 1.0 when nothing is known", () => {
    expect(verdicts(input({ config: three }), null, "claude").map((v) => v.weight)).toEqual([1, 1, 2])
  })

  it("get 1.0 when every known account is closed", () => {
    const routeInput = input({ config: three, readings: { a: usage({ locked: true }) } })
    expect(verdicts(routeInput, null, "claude").map((v) => v.weight)).toEqual([0, 1, 2])
  })
})

const placementCounts = (routeInput: RouteInput, clients: ReadonlyArray<string>) => {
  const placed = clients.map((client) => decide(routeInput, client, null).account)
  return routeInput.config.accounts.map(({ name }) => placed.filter((placedOn) => placedOn === name).length)
}

describe("resolve: choosing", () => {
  it("returns the decision with the account's dir, model, family and verdicts", () => {
    const decision = decide(input(), null, "claude-opus-5-5")
    expect(decision).toMatchObject({
      account: "work",
      dir: "/accounts/work",
      model: "claude-opus-5-5",
      family: "opus",
      fellBack: false,
      why: "highest share",
    })
    expect(decision.verdicts.map((v) => v.account)).toEqual(["work", "personal"])
  })

  it("leaves model and family null when the caller does not care", () => {
    expect(decide(input(), null, null)).toMatchObject({ model: null, family: null })
  })

  it("balance without a client takes the highest weight", () => {
    const routeInput = input({ readings: { work: usage({ weekly: window(95, 10) }), personal: usage() } })
    expect(decide(routeInput, null, null).account).toBe("personal")
  })

  it("balance without a client breaks ties in config order", () => {
    expect(decide(input({ config: four() }), null, null).account).toBe("a")
  })

  it("balance with a client places it by its mixed FNV-1a hash", () => {
    // placement("foobar") = 0x0c0da6dc (0.047 of the range), "a" = 0x1a80b1b3 (0.104),
    // "docs" = 0xccc6ab3f (0.800).
    expect(decide(input({ config: four() }), "foobar", null)).toMatchObject({
      account: "a",
      why: "placed by client foobar",
    })
    expect(decide(input({ config: four() }), "a", null).account).toBe("a")
    expect(decide(input({ config: four() }), "docs", null).account).toBe("d")
  })

  it("balance spreads names that differ only in their last character over equal shares", () => {
    const workers = placementCounts(
      input(),
      Array.from({ length: 100 }, (_, i) => `worker-${i + 1}`),
    )
    for (const count of workers) expect(count).toBeGreaterThanOrEqual(35)
    for (const count of workers) expect(count).toBeLessThanOrEqual(65)
    const fleet = placementCounts(
      input(),
      [..."abcdefghijklmnopqrstuvwxyz"].map((letter) => `fleet-${letter}`),
    )
    for (const count of fleet) expect(count).toBeGreaterThanOrEqual(8)
    for (const count of fleet) expect(count).toBeLessThanOrEqual(18)
  })

  it("balance placement is stable across calls and under small weight changes", () => {
    const steady = input({ config: four() })
    const clients = ["build", "review", "docs", "release", "a", "foobar", "nightly", "triage"]
    const first = clients.map((client) => decide(steady, client, null).account)
    expect(clients.map((client) => decide(steady, client, null).account)).toEqual(first)
    expect(new Set(first).size).toBeGreaterThan(1)

    const drifted = input({
      config: four(),
      readings: {
        a: usage({ weekly: window(1, 99) }),
        b: usage({ weekly: window(1, 99) }),
        c: usage({ weekly: window(1, 99) }),
        d: usage({ weekly: window(1, 99) }),
      },
    })
    expect(decide(drifted, "foobar", null).account).toBe("a")
  })

  it("balance moves a client off an account that closes", () => {
    const routeInput = input({ config: four(), markers: [marker("a", null)] })
    expect(decide(routeInput, "foobar", null).account).not.toBe("a")
  })

  it("ordered takes the first open account in config order", () => {
    const routeInput = input({ config: four({ strategy: "ordered" }), markers: [marker("a", null)] })
    expect(decide(routeInput, "foobar", null)).toMatchObject({
      account: "b",
      why: "first open account in order",
    })
  })

  for (const strategy of ["balance", "ordered"] as const) {
    it(`a pin wins while its account is open (${strategy})`, () => {
      const routeInput = input({ config: four({ strategy, pins: { build: "b" } }) })
      expect(decide(routeInput, "build", null)).toMatchObject({ account: "b", why: "pinned for build" })
    })
  }

  it("a closed pin falls through to the strategy", () => {
    const routeInput = input({
      config: four({ strategy: "ordered", pins: { build: "a" } }),
      markers: [marker("a", null)],
    })
    expect(decide(routeInput, "build", null).account).toBe("b")
  })

  it("a pin applies only to its own client", () => {
    const routeInput = input({ config: four({ strategy: "ordered", pins: { build: "d" } }) })
    expect(decide(routeInput, "review", null).account).toBe("a")
    expect(decide(routeInput, null, null).account).toBe("a")
  })

  it("never chooses a disabled account or one without credentials", () => {
    const routeInput = input({
      config: config({
        strategy: "ordered",
        accounts: [account("a", { enabled: false }), account("b"), account("c")],
      }),
      withCredentials: ["a", "c"],
    })
    expect(decide(routeInput, null, null).account).toBe("c")
  })
})

describe("resolve: deny, fallback and no route", () => {
  const opusFull = {
    work: usage({ models: { opus: window(99) } }),
    personal: usage({ models: { opus: window(97) } }),
  }

  it("falls back when no account is open for the family", () => {
    const routeInput = input({ config: config({ fallbackModel: "sonnet" }), readings: opusFull })
    expect(decide(routeInput, null, "opus")).toMatchObject({
      model: "sonnet",
      family: "sonnet",
      fellBack: true,
      why: "no account is open for opus; fell back to sonnet, highest share",
    })
  })

  it("falls back when the family is denied", () => {
    const routeInput = input({
      config: config({
        fallbackModel: "claude-sonnet-4-5",
        models: { opus: new ModelRule({ maxPct: null, deny: true }) },
      }),
    })
    expect(decide(routeInput, null, "claude-opus-5-5")).toMatchObject({
      model: "claude-sonnet-4-5",
      family: "sonnet",
      fellBack: true,
    })
  })

  it.each(["opusplan", "opusplan[1m]", "best", "default"])("applies the opus deny rule to %s", (model) => {
    const routeInput = input({
      config: config({ models: { opus: new ModelRule({ maxPct: null, deny: true }) } }),
    })
    expect(noRoute(routeInput, null, model).message).toBe("opus is denied by config")
  })

  it("applies the opus ceiling to opusplan", () => {
    const routeInput = input({ readings: opusFull })
    expect(noRoute(routeInput, null, "opusplan").message).toBe("no account is open for opus")
  })

  it("refuses a family it knows no rule for instead of skipping the rules", () => {
    expect(noRoute(input(), null, "claude-mythos-1").message).toBe(
      "mythos is not a known model family; add [models.mythos] to route it",
    )
    expect(noRoute(input(), null, "claude-4").message).toBe("claude-4 is not a model name")
    expect(noRoute(input(), null, "constructor").message).toBe(
      "constructor is not a known model family; add [models.constructor] to route it",
    )
  })

  it("routes a family the config names, and falls back from one it does not", () => {
    const named = input({
      config: config({ models: { mythos: new ModelRule({ maxPct: null, deny: false }) } }),
    })
    expect(decide(named, null, "mythos").family).toBe("mythos")
    const routeInput = input({ config: config({ fallbackModel: "sonnet" }) })
    expect(decide(routeInput, null, "mythos")).toMatchObject({
      family: "sonnet",
      fellBack: true,
      why: "mythos is not a known model family; add [models.mythos] to route it; fell back to sonnet, highest share",
    })
  })

  it("returns NoRoute for a denied family without a fallback", () => {
    const routeInput = input({
      config: config({ models: { opus: new ModelRule({ maxPct: null, deny: true }) } }),
    })
    expect(noRoute(routeInput, null, "opus")).toMatchObject({
      model: "opus",
      message: "opus is denied by config",
    })
  })

  it("does not fall back to the same family", () => {
    const routeInput = input({ config: config({ fallbackModel: "claude-opus-4-1" }), readings: opusFull })
    expect(noRoute(routeInput, null, "opus").message).toBe("no account is open for opus")
  })

  it("returns NoRoute when the fallback is closed too, with the fallback's verdicts", () => {
    const routeInput = input({
      config: config({ fallbackModel: "sonnet" }),
      readings: opusFull,
      markers: [marker("work", "sonnet"), marker("personal", null)],
    })
    const failure = noRoute(routeInput, null, "opus")
    expect(failure.message).toBe(
      "no account is open for opus, and for the fallback sonnet: no account is open for sonnet",
    )
    expect(failure.verdicts.map((v) => v.why)).toEqual([
      `limited until ${stamp(NOW + HOUR)}: usage limit`,
      `limited until ${stamp(NOW + HOUR)}: usage limit`,
    ])
  })

  it("explains every account when nothing is open", () => {
    const routeInput = input({
      config: config({
        accounts: [account("work"), account("personal"), account("spare", { enabled: false })],
      }),
      readings: { work: usage({ weekly: window(100) }), personal: usage({ locked: true }) },
    })
    const failure = noRoute(routeInput, "build", null)
    expect(failure).toMatchObject({ model: null, message: "no account is open for any model" })
    expect(failure.verdicts.map((v) => [v.account, v.open, v.why])).toEqual([
      ["work", false, "weekly at 100% (ceiling 100%)"],
      ["personal", false, "locked"],
      ["spare", false, "disabled"],
    ])
  })
})
