import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Exit, Fiber, Predicate } from "effect"
import { TestClock } from "effect/testing"
import { Marker, Usage, UsageWindow } from "#domain/Domain.ts"
import { DAY } from "#domain/Format.ts"
import { withEnv } from "#test/support/Env.ts"
import { run, setup, weekly } from "#test/support/Launcher.ts"

describe("Launcher.run", () => {
  it.effect("launches the command as the picked account and records the session", () =>
    run(
      Effect.gen(function* () {
        const { command, work, store, probes, notices, launch, setReadings, session } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        const listeners = process.listenerCount("SIGINT")

        const exitCode = yield* launch({ client: "ci", model: "opus", command: [command, "0"] })
        assert.strictEqual(exitCode, 0)
        const { args, env } = yield* session
        assert.strictEqual(args, "0")
        assert.strictEqual(env["CLAUDE_CONFIG_DIR"], work.dir)
        assert.strictEqual(env["JUGGLER_ACCOUNT"], "work")
        assert.strictEqual(env["ANTHROPIC_MODEL"], "opus")
        assert.deepStrictEqual(notices, [])
        assert.deepStrictEqual(probes, [])
        assert.strictEqual(process.listenerCount("SIGINT"), listeners)

        const [record] = yield* store.sessions(0)
        assert.deepStrictEqual(
          {
            account: record?.account,
            client: record?.client,
            model: record?.model,
            exitCode: record?.exitCode,
          },
          { account: "work", client: "ci", model: "opus", exitCode: 0 },
        )
      }),
    ),
  )

  it.effect("runs the default account without CLAUDE_CONFIG_DIR or a model override", () =>
    run(
      Effect.gen(function* () {
        const { launch, setReadings, session, store } = yield* setup
        yield* setReadings({ work: weekly(0, 90), personal: weekly(0, 10) })
        assert.strictEqual(yield* launch({}), 0)
        const { env } = yield* session
        assert.strictEqual(env["CLAUDE_CONFIG_DIR"], "unset")
        assert.strictEqual(env["JUGGLER_ACCOUNT"], "personal")
        assert.strictEqual(env["ANTHROPIC_MODEL"], "unset")
        assert.strictEqual((yield* store.sessions(0))[0]?.client, "-")
      }),
    ),
  )

  it.effect("starts the provider's own command with --model and its directory when given none", () =>
    run(
      Effect.gen(function* () {
        const { gpt, launch, session, notices } = yield* setup
        // The fake exits with its first argument as the code, which is --model here.
        yield* launch({ model: "gpt-6.3-astra", command: [] })
        const { args, env } = yield* session
        assert.strictEqual(args, "--model gpt-6.3-astra")
        assert.strictEqual(env["CODEX_HOME"], gpt.dir)
        assert.strictEqual(env["CLAUDE_CONFIG_DIR"], "unset")
        assert.strictEqual(env["JUGGLER_ACCOUNT"], "gpt")
        assert.strictEqual(env["ANTHROPIC_MODEL"], "unset")
        assert.deepStrictEqual(notices, [])
      }),
    ),
  )

  it.effect("routes a Codex session without consulting ANTHROPIC_MODEL", () =>
    run(
      Effect.gen(function* () {
        const { launch, session, notices } = yield* setup
        yield* withEnv({ ANTHROPIC_MODEL: "opus", CLAUDE_CODE_USE_BEDROCK: "1" })
        const code = yield* launch({ provider: "codex", command: [] }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()),
        )
        assert.strictEqual(code, 0)
        assert.strictEqual((yield* session).args, "")
        assert.strictEqual((yield* session).env["JUGGLER_ACCOUNT"], "gpt")
        assert.deepStrictEqual(notices, [])
      }),
    ),
  )

  it.effect("routes a known CLI to its provider, and refuses it for another provider", () =>
    run(
      Effect.gen(function* () {
        const { codex, launch, session } = yield* setup
        yield* launch({ command: [codex] })
        assert.strictEqual((yield* session).env["JUGGLER_ACCOUNT"], "gpt")
        const exit = yield* Effect.exit(launch({ provider: "claude", command: [codex, "exec"] }))
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(exit), "is the codex CLI and cannot start on a claude account")
      }),
    ),
  )

  it.effect("removes credentials that would replace the account's login, with one notice", () =>
    run(
      Effect.gen(function* () {
        const { launch, setReadings, session, notices } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        yield* withEnv({ ANTHROPIC_API_KEY: "fake-api-key", CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth-token" })
        // The default provider keeps the environment it first saw.
        yield* launch({}).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()))
        const { env } = yield* session
        assert.strictEqual(env["ANTHROPIC_API_KEY"], "unset")
        assert.strictEqual(env["CLAUDE_CODE_OAUTH_TOKEN"], "unset")
        assert.strictEqual(env["ANTHROPIC_AUTH_TOKEN"], "unset")
        assert.deepStrictEqual(notices, [
          "juggler: ignoring ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN so the session uses the work login",
        ])
      }),
    ),
  )

  it.effect("routes for an inherited ANTHROPIC_MODEL, so that model's ceiling applies", () =>
    run(
      Effect.gen(function* () {
        const { launch, setReadings, session, notices } = yield* setup
        const opusFull = new Usage({
          ...weekly(0, 10),
          models: { opus: new UsageWindow({ pct: 99, resetsAt: 3 * DAY }) },
        })
        yield* setReadings({ work: opusFull, personal: weekly(0, 50) })
        yield* withEnv({ ANTHROPIC_MODEL: "opus" })
        yield* launch({}).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv()))
        const { env } = yield* session
        assert.strictEqual(env["JUGGLER_ACCOUNT"], "personal")
        assert.strictEqual(env["ANTHROPIC_MODEL"], "opus")
        assert.deepStrictEqual(notices, ["juggler: routing for opus from ANTHROPIC_MODEL"])
      }),
    ),
  )

  it.effect("says that a --model in the command is not seen by routing", () =>
    run(
      Effect.gen(function* () {
        const { command, launch, setReadings, notices } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        assert.strictEqual(yield* launch({ command: [command, "0", "--model=opus"] }), 0)
        assert.lengthOf(notices, 1)
        assert.include(notices[0], "routing does not see the command's --model")
      }),
    ),
  )

  it.effect("refuses to start a session that a provider switch sends elsewhere", () =>
    run(
      Effect.gen(function* () {
        const { fs, out, launch, setReadings } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        yield* withEnv({ CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "0" })
        const exit = yield* Effect.exit(
          launch({}).pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv())),
        )
        assert.include(String(exit), "CLAUDE_CODE_USE_BEDROCK sends the session to another provider")
        assert.notInclude(String(exit), "VERTEX")
        assert.isFalse(yield* fs.exists(out))
      }),
    ),
  )

  it.effect("forwards a non-zero exit code and probes that account once", () =>
    run(
      Effect.gen(function* () {
        const { command, launch, setReadings, store, probes } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        yield* TestClock.setTime(1000)
        assert.strictEqual(yield* launch({ command: [command, "7"] }), 7)
        assert.deepStrictEqual(probes, ["work"])
        const reading = (yield* store.read).readings["work"]
        assert.strictEqual(Predicate.isTagged(reading, "Usage") ? reading.weekly?.pct : null, 99)
        assert.strictEqual((yield* store.sessions(0))[0]?.exitCode, 7)
        assert.strictEqual((yield* store.samples("work", 0)).length, 1)
      }),
    ),
  )

  it.effect("exits 128 plus the signal number when the child is killed by a signal", () =>
    run(
      Effect.gen(function* () {
        const { launch, setReadings, store, probes } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        assert.strictEqual(yield* launch({ command: ["sh", "-c", "kill -TERM $$"] }), 143)
        assert.strictEqual((yield* store.sessions(0))[0]?.exitCode, 143)
        assert.deepStrictEqual(probes, ["work"])
      }),
    ),
  )

  it.effect("fails with NoRoute when nothing is open, without starting anything", () =>
    run(
      Effect.gen(function* () {
        const { fs, out, launch, setReadings } = yield* setup
        yield* setReadings({ work: weekly(0, 100), personal: weekly(0, 100) })
        const exit = yield* Effect.exit(launch({}))
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(exit), "NoRoute")
        assert.isFalse(yield* fs.exists(out))
      }),
    ),
  )

  it.effect("with wait, checks again every 60 seconds until an account opens", () =>
    run(
      Effect.gen(function* () {
        const { fs, out, launch, setReadings, store, notices } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 100) })
        yield* store.setMarker(
          new Marker({
            account: "work",
            family: null,
            setAt: 0,
            until: 30_000,
            statedReset: null,
            reason: "limit",
          }),
        )
        const fiber = yield* Effect.forkChild(launch({ wait: true }))
        for (let i = 0; i < 250 && notices.length === 0; i++)
          yield* TestClock.withLive(Effect.sleep("20 millis"))
        assert.match(notices[0] ?? "", /^juggler: no account is open for any model; waiting/)

        yield* TestClock.adjust("59 seconds")
        yield* TestClock.withLive(Effect.sleep("100 millis"))
        assert.isFalse(yield* fs.exists(out))

        yield* TestClock.adjust("1 second")
        assert.strictEqual(yield* Fiber.join(fiber), 0)
        assert.isTrue(yield* fs.exists(out))
      }),
    ),
  )

  it.effect("fails with LaunchError when the command cannot be started", () =>
    run(
      Effect.gen(function* () {
        const { launch, setReadings, store } = yield* setup
        yield* setReadings({ work: weekly(0, 10), personal: weekly(0, 90) })
        const exit = yield* Effect.exit(launch({ command: ["/nonexistent/claude-for-test"] }))
        assert.include(String(exit), "LaunchError")
        assert.deepStrictEqual(yield* store.sessions(0), [])
      }),
    ),
  )
})
