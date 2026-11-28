import { assert, describe } from "@effect/vitest"
import { Clock, Effect, FileSystem, Schema } from "effect"
import { DAY, HOUR } from "#domain/Format.ts"
import { credentials, dataOf, juggler, REFUSED_TOKEN, Sandbox, sandboxed } from "#test/support/Sandbox.ts"

const Doctor = Schema.Struct({
  checks: Schema.Array(Schema.Struct({ level: Schema.String, subject: Schema.String })),
})

const lineOf = (stdout: string, subject: string) =>
  stdout.split("\n").find((line) => line.split(/\s+/)[1] === subject) ?? ""

sandboxed("juggler cli diagnostics", (it) => {
  it.effect("starts from probed readings, one account without a login and one the endpoint refuses", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home } = yield* Sandbox
      assert.strictEqual((yield* juggler(["init"])).code, 0)
      assert.strictEqual((yield* juggler(["account", "add", "personal"])).code, 0)
      assert.strictEqual((yield* juggler(["account", "add", "team"])).code, 0)
      const now = yield* Clock.currentTimeMillis
      yield* fs.writeFileString(`${home}/.claude-team/.credentials.json`, credentials(REFUSED_TOKEN, now))
      assert.strictEqual((yield* juggler(["status", "--refresh"])).code, 0)
    }),
  )

  describe("diagnostics", () => {
    it.effect("doctor reports each check with a next step and exits 1 on a failure", () =>
      Effect.gen(function* () {
        const { home } = yield* Sandbox
        const result = yield* juggler(["doctor"], { env: { ANTHROPIC_API_KEY: "set-in-shell" } })
        assert.strictEqual(result.code, 1)
        const lines = result.stdout.split("\n")
        const line = (subject: string) => lines.find((l) => l.split(/\s+/)[1] === subject) ?? ""
        assert.match(line("runtime"), /^ok +runtime +juggler \d+\.\d+\.\d+\S*, node \d+\.\d+\.\d+$/)
        assert.match(line("config"), /^ok/)
        assert.match(
          line("default"),
          /^ok +default +login \(max\), token 5h left, sign-in 20d left, probe ok$/,
        )
        assert.match(line("personal"), /^fail +personal +no login: /)
        assert.include(
          result.stdout,
          `next: run CLAUDE_CONFIG_DIR=${home}/.claude-personal claude in a terminal and type /login`,
        )
        assert.match(line("team"), /^fail +team +login \(max\), .*, probe failed: signed_out$/)
        assert.include(
          result.stdout,
          `next: run CLAUDE_CONFIG_DIR=${home}/.claude-team claude in a terminal and type /login`,
        )
        assert.match(line("endpoint"), /^ok +endpoint +answered for default, work$/)
        assert.match(line("claude"), /^ok +claude +1\.0\.0 \(Claude Code\)$/)
        assert.match(line("environment"), /^warn +environment +ANTHROPIC_API_KEY is set$/)
        assert.notInclude(result.stdout, "set-in-shell")

        const json = dataOf(Doctor, yield* juggler(["doctor", "--json"]))
        assert.deepStrictEqual(
          json.checks.filter((check) => check.level === "fail").map((check) => check.subject),
          ["personal", "team"],
        )
      }),
    )

    it.effect("routing gives no session to the account whose login the endpoint refused", () =>
      Effect.gen(function* () {
        const status = yield* juggler(["status"])
        const team = status.stdout.split("\n").find((line) => line.startsWith("team ")) ?? ""
        assert.match(team, /sign-in expired; run \/login/)
        for (const letter of "abcdefgh") {
          const pick = yield* juggler(["pick", "--client", `fleet-${letter}`])
          assert.strictEqual(pick.code, 0, pick.stderr)
          assert.notMatch(pick.stdout, /^team\b/)
        }
      }),
    )

    it.effect("doctor only warns when the endpoint refuses a token that a session can still refresh", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { home } = yield* Sandbox
        const now = yield* Clock.currentTimeMillis
        const login = (refreshTokenExpiresAt: number) =>
          JSON.stringify({
            claudeAiOauth: {
              accessToken: REFUSED_TOKEN,
              expiresAt: now - 2 * HOUR,
              refreshTokenExpiresAt,
              subscriptionType: "max",
            },
          })
        const teamLogin = `${home}/.claude-team/.credentials.json`

        yield* fs.writeFileString(teamLogin, login(now + 20 * DAY))
        const idle = yield* juggler(["doctor"])
        assert.match(
          lineOf(idle.stdout, "team"),
          /^warn +team +login \(max\), token expired 2h ago, sign-in 20d left, probe failed: unauthorized$/,
        )
        assert.include(
          idle.stdout,
          `next: run one session on it (CLAUDE_CONFIG_DIR=${home}/.claude-team claude -p hi), or let the daemon's keepalive refresh it`,
        )
        assert.notInclude(idle.stdout, `CLAUDE_CONFIG_DIR=${home}/.claude-team claude in a terminal`)

        yield* fs.writeFileString(teamLogin, login(now - HOUR))
        const signedOut = yield* juggler(["doctor"])
        assert.match(
          lineOf(signedOut.stdout, "team"),
          /^fail +team +.*sign-in expired, probe failed: signed_out$/,
        )
        assert.include(
          signedOut.stdout,
          `next: run CLAUDE_CONFIG_DIR=${home}/.claude-team claude in a terminal and type /login`,
        )
        yield* fs.writeFileString(teamLogin, credentials(REFUSED_TOKEN, now))
      }),
    )

    it.effect("statusline marks the current session's account and prefers its live numbers", () =>
      Effect.gen(function* () {
        const { home } = yield* Sandbox
        const live = JSON.stringify({ rate_limits: { seven_day: { used_percentage: 70 } } })
        const result = yield* juggler(["statusline"], {
          stdin: live,
          env: { CLAUDE_CONFIG_DIR: `${home}/.claude-work` },
        })
        assert.strictEqual(result.code, 0, result.stderr)
        assert.strictEqual(result.stdout, "juggler default 64% wk  work* 70% wk 41% 5h  personal ?  team ?\n")
      }),
    )

    it.effect("usage errors exit 2 and --version prints the version", () =>
      Effect.gen(function* () {
        const unknown = yield* juggler(["status", "--bogus"])
        assert.strictEqual(unknown.code, 2)
        assert.strictEqual(unknown.stdout, "")
        assert.match(unknown.stderr, /^juggler: .*--bogus.*\nRun juggler status --help for usage\.\n$/)

        const version = yield* juggler(["--version"])
        assert.strictEqual(version.code, 0)
        assert.match(version.stdout, /^juggler v\d+\.\d+\.\d+/)
      }),
    )

    it.effect("help lists the global flags juggler supports, without --wizard", () =>
      Effect.gen(function* () {
        const help = yield* juggler(["--help"])
        assert.strictEqual(help.code, 0, help.stderr)
        assert.include(help.stdout, "--completions")
        assert.include(help.stdout, "--log-level")
        assert.notInclude(help.stdout, "--wizard")
        assert.strictEqual((yield* juggler(["--wizard"])).code, 2)
      }),
    )
  })
})
