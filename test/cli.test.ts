import { assert, describe } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { Decision, UsageWindow } from "#domain/Domain.ts"
import { ACCOUNTS_WITH_LOGIN, dataOf, juggler, Sandbox, sandboxed } from "#test/support/Sandbox.ts"

const Named = Schema.Struct({ name: Schema.String })
const Initialised = Schema.Struct({ accounts: Schema.Array(Named) })
const AccountRows = Schema.Array(Schema.Struct({ name: Schema.String, login: Schema.Boolean }))
const StatusData = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      why: Schema.String,
      weekly: Schema.NullOr(UsageWindow),
      models: Schema.Record(Schema.String, UsageWindow),
    }),
  ),
  sessions: Schema.Array(Schema.Struct({ account: Schema.String, sessions: Schema.Int, failed: Schema.Int })),
})

sandboxed("juggler cli", (it) => {
  describe("setup", () => {
    it.effect("init finds the logins in ~/.claude and ~/.claude-*", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { home } = yield* Sandbox
        const result = yield* juggler(["init", "--json"])
        assert.strictEqual(result.code, 0, result.stderr)
        const data = dataOf(Initialised, result)
        assert.deepStrictEqual(
          data.accounts.map((account) => account.name),
          [...ACCOUNTS_WITH_LOGIN],
        )
        assert.isTrue(yield* fs.exists(`${home}/config/config.toml`))

        const again = yield* juggler(["init"])
        assert.strictEqual(again.code, 1)
        assert.match(again.stderr, /^juggler: .*a config already exists; edit it, or pass --force/)
      }),
    )

    it.effect("account add creates a private directory, links shared files and prints the login step", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { home } = yield* Sandbox
        const dir = `${home}/.claude-personal`
        const result = yield* juggler(["account", "add", "personal"])
        assert.strictEqual(result.code, 0, result.stderr)
        assert.include(result.stdout, `run CLAUDE_CONFIG_DIR=${dir} claude in a terminal and type /login`)
        assert.include(
          result.stdout,
          "linked settings.json, agents, commands, skills, plugins from ~/.claude",
        )

        assert.strictEqual((yield* fs.stat(dir)).mode & 0o777, 0o700)
        assert.strictEqual(yield* fs.readLink(`${dir}/settings.json`), `${home}/.claude/settings.json`)
        assert.isFalse(yield* fs.exists(`${dir}/CLAUDE.md`))

        const list = dataOf(AccountRows, yield* juggler(["account", "list", "--json"]))
        assert.deepStrictEqual(
          list.map((account) => [account.name, account.login]),
          [
            ["default", true],
            ["work", true],
            ["personal", false],
          ],
        )

        const duplicate = yield* juggler(["account", "add", "personal"])
        assert.strictEqual(duplicate.code, 2)
        assert.strictEqual(duplicate.stderr, "juggler: an account named personal already exists\n")
      }),
    )
  })

  describe("routing", () => {
    it.effect("status --refresh --json probes each login once and reports its windows", () =>
      Effect.gen(function* () {
        const sandbox = yield* Sandbox
        const result = yield* juggler(["status", "--refresh", "--json"])
        assert.strictEqual(result.code, 0, result.stderr)
        const accounts = dataOf(StatusData, result).accounts
        assert.deepStrictEqual(
          accounts.map((account) => [account.name, account.weekly?.pct ?? null]),
          [
            ["default", 63.5],
            ["work", 63.5],
            ["personal", null],
          ],
        )
        assert.strictEqual(accounts[0]?.models.opus?.pct, 88)
        assert.strictEqual(accounts[2]?.why, "no credentials")
        assert.match(result.stdout, /"resetsAt": "\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/)
        assert.notMatch(result.stdout, /"(at|readingAt|resetsAt|tokenExpiresAt|signInExpiresAt)": \d/)

        assert.deepStrictEqual(
          sandbox.requests.map((request) => request.authorization ?? "none").toSorted(),
          ["Bearer test-token-default", "Bearer test-token-work"],
        )
        assert.isTrue(sandbox.requests.every((request) => request.userAgent?.startsWith("juggler/")))
        assert.notInclude(result.stdout + result.stderr, "test-token")

        const human = yield* juggler(["status"])
        assert.match(human.stdout, /^account\s+share\s+5h\s+week\s+opus\s+token\s+sign-in/)
        assert.match(human.stdout, /\nwork\s+50%\s+41% 4h\s+64% 2d\s+88% 2d\s+5h\s+20d\s+open/)
      }),
    )

    it.effect("pick --json names an open account, and --shell prints the same decision", () =>
      Effect.gen(function* () {
        const result = yield* juggler(["pick", "--client", "nightly", "--model", "sonnet", "--json"])
        assert.strictEqual(result.code, 0, result.stderr)
        const decision = dataOf(Decision, result)
        assert.include(ACCOUNTS_WITH_LOGIN, decision.account)
        assert.strictEqual(decision.family, "sonnet")
        assert.isFalse(decision.fellBack)

        const shell = yield* juggler(["pick", "--client", "nightly", "--model", "sonnet", "--shell"])
        assert.include(shell.stdout, `export JUGGLER_ACCOUNT=${decision.account}`)
        assert.include(shell.stdout, "export ANTHROPIC_MODEL=sonnet")
        assert.notInclude(shell.stdout, "HOME")

        const both = yield* juggler(["pick", "--json", "--shell"])
        assert.strictEqual(both.code, 2)

        const inherited = yield* juggler(["pick", "--json"], { env: { ANTHROPIC_MODEL: "haiku" } })
        assert.strictEqual(dataOf(Decision, inherited).family, "haiku")
        assert.strictEqual(inherited.stderr, "juggler: routing for haiku from ANTHROPIC_MODEL\n")
      }),
    )

    it.effect("run starts the command as the picked account and passes its exit code through", () =>
      Effect.gen(function* () {
        const { home } = yield* Sandbox
        const result = yield* juggler(
          ["run", "--client", "ci", "--model", "opus", "--", "claude", "-p", "hi"],
          {
            env: { ANTHROPIC_API_KEY: "should-not-leak" },
          },
        )
        assert.strictEqual(result.code, 0, result.stderr)
        const account = /^account=(\S+)$/m.exec(result.stdout)?.[1]
        assert.include(ACCOUNTS_WITH_LOGIN, account)
        const expectedDir = account === "default" ? "unset" : `${home}/.claude-work`
        assert.include(result.stdout, `config=${expectedDir}\nmodel=opus\napikey=unset\nargs=-p hi\n`)
        assert.include(result.stderr, "ignoring ANTHROPIC_API_KEY")

        const failed = yield* juggler(["run", "--client", "ci"], { env: { FAKE_EXIT: "7" } })
        assert.strictEqual(failed.code, 7)

        const sessions = dataOf(StatusData, yield* juggler(["status", "--json"])).sessions
        assert.deepStrictEqual(
          sessions.map((s) => [s.sessions, s.failed]),
          [[2, 1]],
        )
      }),
    )
  })
})
