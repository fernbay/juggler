import { assert, describe, it } from "@effect/vitest"
import { Effect, Predicate } from "effect"
import { TestClock } from "effect/testing"
import { Account, Marker, ProbeFailed, Usage } from "#domain/Domain.ts"
import { DAY, HOUR, MINUTE } from "#domain/Format.ts"
import { verdicts } from "#routing/Router.ts"
import { account, makeConfig, marker, messages, run, setup, usage } from "#test/support/Daemon.ts"

describe("Daemon.tick", () => {
  it.effect("probes enabled accounts with credentials and stores their readings", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([
          account("work"),
          account("home"),
          account("off", false),
        ])
        delete world.tokens["home"]
        yield* TestClock.setTime(5 * MINUTE)
        yield* daemon.tick
        assert.deepStrictEqual(world.probes, ["work"])
        const state = yield* store.read
        assert.deepStrictEqual(Object.keys(state.readings), ["work"])
        assert.strictEqual(state.tickedAt, 5 * MINUTE)
        assert.strictEqual((yield* store.samples("work", 0)).length, 1)
        assert.strictEqual(world.keepalives.length, 1)
        assert.strictEqual(world.keepalives[0]?.lastReading.at, 5 * MINUTE)
      }),
    ),
  )

  it.effect("keeps the last good reading through failures until it is stale, reporting once", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* daemon.tick
        world.respond = (_, now) => new ProbeFailed({ at: now, reason: "network", detail: "request failed" })
        for (const minute of [1, 2, 3]) {
          yield* TestClock.setTime(minute * MINUTE)
          yield* daemon.tick
        }
        assert.isTrue(Predicate.isTagged((yield* store.read).readings["work"], "Usage"))
        const failures = (yield* store.events(10)).filter((e) => e.message.startsWith("usage probe failed"))
        assert.strictEqual(failures.length, 1)

        yield* TestClock.setTime(31 * MINUTE)
        yield* daemon.tick
        const failed = yield* store.read
        assert.isTrue(Predicate.isTagged(failed.readings["work"], "ProbeFailed"))
        assert.strictEqual(failed.lastUsage?.["work"]?.at, 0)
        yield* TestClock.setTime(32 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.read).lastUsage?.["work"]?.at, 0)

        world.respond = (_, now) => usage(now, 40)
        yield* daemon.tick
        assert.isUndefined((yield* store.read).lastUsage?.["work"])
        world.respond = (_, now) => new ProbeFailed({ at: now, reason: "network", detail: "request failed" })
        yield* daemon.tick
        assert.strictEqual(
          messages(yield* store.events(10)).filter((m) => m.startsWith("usage probe")).length,
          2,
        )
      }),
    ),
  )

  it.effect("replaces a good reading at once when the login is dead, and routing closes the account", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* daemon.tick
        world.respond = (_, now) =>
          new ProbeFailed({ at: now, reason: "signed_out", detail: "sign-in expired" })
        yield* TestClock.setTime(MINUTE)
        yield* daemon.tick
        const state = yield* store.read
        assert.deepInclude(state.readings["work"], { _tag: "ProbeFailed", reason: "signed_out" })
        assert.strictEqual(state.lastUsage?.["work"]?.at, 0)
        const config = makeConfig([account("work")], null)
        const input = { config, state, markers: [], now: MINUTE, withCredentials: new Set(["work"]) }
        assert.deepInclude(verdicts(input, null, "claude")[0], {
          open: false,
          why: "sign-in expired; run /login",
        })
        assert.include(
          messages(yield* store.events(10)),
          "usage probe failed (signed_out: sign-in expired); no new sessions until a probe succeeds",
        )

        world.respond = (_, now) => usage(now, 40)
        yield* TestClock.setTime(2 * MINUTE)
        yield* daemon.tick
        assert.isTrue(Predicate.isTagged((yield* store.read).readings["work"], "Usage"))
      }),
    ),
  )

  it.effect("clears a marker without a stated reset once a reading 10 minutes later shows room", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* store.setMarker(marker({ setAt: 0, until: 5 * HOUR }))

        yield* TestClock.setTime(9 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => usage(now, 100)
        yield* TestClock.setTime(11 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => usage(now, 40)
        yield* TestClock.setTime(12 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 0)
        assert.include(messages(yield* store.events(10)), "all models open again; limit cleared")
      }),
    ),
  )

  it.effect("keeps a marker that was replaced after it was read, without an alert", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* store.setMarker(marker({ setAt: 0, until: 5 * HOUR }))
        const newer = marker({ setAt: 11 * MINUTE, until: 6 * HOUR, reason: "rejected again" })
        world.afterMarkersRead = Effect.orDie(store.setMarker(newer))

        yield* TestClock.setTime(12 * MINUTE)
        yield* daemon.tick
        assert.deepStrictEqual(yield* store.markers, [newer])
        assert.notInclude(messages(yield* store.events(10)), "all models open again; limit cleared")
      }),
    ),
  )

  it.effect("reports a cleared marker once when two ticks judge it together", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* store.setMarker(marker({ setAt: 0, until: 5 * HOUR }))
        world.afterMarkersRead = Effect.orDie(daemon.tick)

        yield* TestClock.setTime(12 * MINUTE)
        yield* daemon.tick
        assert.deepStrictEqual(yield* store.markers, [])
        const cleared = messages(yield* store.events(10)).filter((m) => m.endsWith("limit cleared"))
        assert.strictEqual(cleared.length, 1)
      }),
    ),
  )

  it.effect("checks a family marker against that family's window", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        yield* store.setMarker(marker({ family: "opus", setAt: 0, until: 5 * HOUR }))
        world.respond = (_, now) => usage(now, 40, { opus: 97 })
        yield* TestClock.setTime(20 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => usage(now, 40, { opus: 50 })
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 0)
      }),
    ),
  )

  it.effect("holds a marker until its stated reset when the reset is near", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store } = yield* setup([account("work")])
        yield* store.setMarker(marker({ setAt: 0, until: 4 * HOUR, statedReset: 4 * HOUR }))
        yield* TestClock.setTime(3 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        yield* TestClock.setTime(4 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 0)
      }),
    ),
  )

  it.effect("clears an agy marker early on its default family's window, as agy has no week", () =>
    run(
      Effect.gen(function* () {
        const gemini = new Account({ ...account("work"), provider: "agy" })
        const { daemon, store, world } = yield* setup([gemini])
        yield* store.setMarker(marker({ setAt: 0, until: 5 * DAY, statedReset: 5 * DAY }))
        world.respond = (_, now) => new Usage({ ...usage(now, 0, { gemini: 95 }), weekly: null })
        yield* TestClock.setTime(31 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => new Usage({ ...usage(now, 0, { gemini: 40 }), weekly: null })
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 0)
      }),
    ),
  )

  it.effect("clears a far stated reset early once, when usage contradicts it", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        const far = marker({ setAt: 0, until: 5 * DAY, statedReset: 5 * DAY })
        yield* store.setMarker(far)

        yield* TestClock.setTime(29 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => usage(now, 92)
        yield* TestClock.setTime(31 * MINUTE)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)

        world.respond = (_, now) => usage(now, 52)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 0)
        const events = yield* store.events(10)
        assert.isTrue(events.some((e) => e.level === "warn" && e.message.includes("before its stated reset")))

        yield* store.setMarker(new Marker({ ...far, setAt: 32 * MINUTE }))
        yield* TestClock.setTime(2 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* store.markers).length, 1)
      }),
    ),
  )
})
