import { assert, describe } from "@effect/vitest"
import { Clock, Effect, FileSystem, Schema } from "effect"
import { JugglerEvent, Marker } from "#domain/Domain.ts"
import { dataOf, juggler, Sandbox, sandboxed, utcHour } from "#test/support/Sandbox.ts"

const Classification = Schema.Struct({ kind: Schema.String, line: Schema.NullOr(Schema.String) })
const Events = Schema.Struct({ events: Schema.Array(JugglerEvent) })

sandboxed("juggler cli markers", (it) => {
  it.effect("starts from a config with one account that has no login", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* juggler(["init"])).code, 0)
      assert.strictEqual((yield* juggler(["account", "add", "personal"])).code, 0)
    }),
  )

  describe("markers", () => {
    it.effect("limited closes accounts until a stated reset, and pick then exits 3 with the reasons", () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const hour = (utcHour(now) + 3) % 24
        const message = `You've hit your session limit · resets ${hour}:00 (UTC)`
        const marked = yield* juggler(["limited", "default", "--message", message, "--json"])
        assert.strictEqual(marked.code, 0, marked.stderr)
        const marker = dataOf(Marker, marked)
        assert.isNotNull(marker.statedReset)
        assert.strictEqual(utcHour(marker.statedReset ?? 0), hour)
        assert.strictEqual(marker.until, (marker.statedReset ?? 0) + 60_000)
        assert.isNull(marker.family)

        const work = yield* juggler(["limited", "work", "--for", "2h"])
        assert.strictEqual(work.code, 0, work.stderr)
        assert.match(work.stdout, /^work {2}all models limited for 2h, until /)

        const pick = yield* juggler(["pick"])
        assert.strictEqual(pick.code, 3)
        assert.strictEqual(pick.stdout, "")
        assert.match(pick.stderr, /^juggler: no account is open for any model\n {2}default +limited until /)
        assert.match(pick.stderr, /\n {2}personal +no credentials\n$/)

        assert.strictEqual((yield* juggler(["limited", "nobody"])).code, 2)
        assert.strictEqual((yield* juggler(["limited", "work", "--for", "soon"])).code, 2)
      }),
    )

    it.effect("classify prints limit, config or none for a finished log", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { home } = yield* Sandbox
        const limited = `${home}/limited.log`
        const clean = `${home}/clean.log`
        yield* fs.writeFileString(limited, "working on it\nYou've hit your weekly limit · resets 3pm\n")
        yield* fs.writeFileString(clean, "all done\n")

        const limit = yield* juggler(["classify", limited, "--seconds", "30"])
        assert.strictEqual(limit.stdout, "limit You've hit your weekly limit · resets 3pm\n")
        assert.strictEqual((yield* juggler(["classify", clean])).stdout, "none\n")
        assert.deepStrictEqual(dataOf(Classification, yield* juggler(["classify", clean, "--json"])), {
          kind: "none",
          line: null,
        })
      }),
    )

    it.effect("events lists the markers just set", () =>
      Effect.gen(function* () {
        const events = dataOf(Events, yield* juggler(["events", "--json"])).events
        assert.deepStrictEqual(
          events.map((event) => [event.account, event.level]),
          [
            ["default", "warn"],
            ["work", "warn"],
          ],
        )
        const last = yield* juggler(["events", "-n", "1"])
        assert.match(last.stdout, /^\d{4}-\d\d-\d\d \d\d:\d\d {2}warn {2}work {2}all models limited until /)
        assert.strictEqual(last.stdout.trimEnd().split("\n").length, 1)
      }),
    )
  })
})
