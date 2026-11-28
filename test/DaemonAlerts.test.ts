import { assert, describe, it } from "@effect/vitest"
import { Effect, Exit, Fiber, FileSystem, Path } from "effect"
import { TestClock } from "effect/testing"
import { DAY, HOUR } from "#domain/Format.ts"
import {
  account,
  advanceUntil,
  eventually,
  makeConfig,
  messages,
  run,
  setup,
  token,
  usage,
} from "#test/support/Daemon.ts"
import { withEnv } from "#test/support/Env.ts"

describe("Daemon alerts", () => {
  it.effect("alerts on a near-full window at most every 12 hours", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        world.respond = (_, now) => usage(now, 93, { opus: 91, sonnet: 20 })
        const alerts = Effect.map(store.events(50), (events) => events.filter((e) => e.level === "alert"))

        yield* daemon.tick
        assert.deepStrictEqual(
          (yield* alerts).map((e) => e.message.split(",")[0]),
          ["weekly at 93%", "opus weekly at 91%"],
        )
        yield* TestClock.setTime(11 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* alerts).length, 2)
        yield* TestClock.setTime(12 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* alerts).length, 4)
      }),
    ),
  )

  it.effect("runs the alert command with the alert text, without tokens, and does not wait for it", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-alert-" })
        const out = path.join(dir, "alerts.txt")
        yield* withEnv({ CLAUDE_CODE_OAUTH_TOKEN: "shell-secret", ANTHROPIC_API_KEY: "shell-key" })
        const { daemon, world } = yield* setup(
          [account("work")],
          `sleep 0.2; printf '%s\\n' "$JUGGLER_ALERT" "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" "\${ANTHROPIC_API_KEY-unset}" > '${out}.tmp'; mv '${out}.tmp' '${out}'`,
        )
        world.respond = (_, now) => usage(now, 95)
        yield* daemon.tick
        assert.isFalse(yield* fs.exists(out))
        yield* eventually(fs.exists(out))
        assert.match(yield* fs.readFileString(out), /^work: weekly at 95%, resets [^\n]+\nunset\nunset\n$/)
      }),
    ),
  )

  it.effect("warns once a day when an account's sign-in is about to expire", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work"), account("home")])
        world.tokens["work"] = token(4 * DAY)
        world.tokens["home"] = token(30 * DAY)
        const logins = Effect.map(store.events(50), (events) =>
          events.filter((e) => e.message.includes("/login")).map((e) => `${e.account} ${e.message}`),
        )
        yield* daemon.tick
        yield* TestClock.setTime(23 * HOUR)
        yield* daemon.tick
        assert.deepStrictEqual(yield* logins, [
          "work sign-in expires in 4 days; run /login in Claude Code for this account",
        ])
        yield* TestClock.setTime(25 * HOUR)
        yield* daemon.tick
        assert.strictEqual((yield* logins).length, 2)
      }),
    ),
  )
})

describe("Daemon.run", () => {
  it.effect("ticks on the interval and survives a failed tick", () =>
    run(
      Effect.gen(function* () {
        const { daemon, store, world } = yield* setup([account("work")])
        const fiber = yield* Effect.forkChild(daemon.run)
        yield* eventually(Effect.sync(() => world.probes.length === 1))

        world.config = null
        yield* advanceUntil(
          "60 seconds",
          Effect.map(store.events(10), (events) =>
            messages(events).includes("tick failed: broken on purpose"),
          ),
        )

        world.config = makeConfig([account("work")], null)
        yield* advanceUntil(
          "60 seconds",
          Effect.sync(() => world.probes.length >= 2),
        )
        yield* Fiber.interrupt(fiber)
        assert.include(messages(yield* store.events(10)), "daemon started")
      }),
    ),
  )

  it.effect("refuses to start while another daemon holds the lock", () =>
    run(
      Effect.gen(function* () {
        const { daemon, fs, path, stateDir } = yield* setup([account("work")])
        const first = yield* Effect.forkChild(daemon.run)
        yield* eventually(fs.exists(path.join(stateDir, "daemon.lock")))
        const second = yield* Effect.exit(daemon.run)
        assert.isTrue(Exit.isFailure(second))
        assert.include(String(second), "DaemonRunning")

        yield* Fiber.interrupt(first)
        assert.isFalse(yield* fs.exists(path.join(stateDir, "daemon.lock")))
      }),
    ),
  )
})
