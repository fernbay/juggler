import { assert } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { dataOf, juggler, Sandbox, sandboxed } from "#test/support/Sandbox.ts"

const AccountRows = Schema.Array(
  Schema.Struct({ name: Schema.String, dir: Schema.String, login: Schema.Boolean }),
)

sandboxed("juggler cli accounts", (it) => {
  it.effect("account add creates missing shared directories in ~/.claude so later installs reach it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home } = yield* Sandbox
      assert.strictEqual((yield* juggler(["init"])).code, 0)
      assert.isFalse(yield* fs.exists(`${home}/.claude/plugins`))

      const result = yield* juggler(["account", "add", "personal"])
      assert.strictEqual(result.code, 0, result.stderr)
      for (const name of ["agents", "commands", "skills", "plugins"]) {
        assert.strictEqual((yield* fs.stat(`${home}/.claude/${name}`)).type, "Directory")
        assert.strictEqual(yield* fs.readLink(`${home}/.claude-personal/${name}`), `${home}/.claude/${name}`)
      }
      yield* fs.makeDirectory(`${home}/.claude/plugins/cache`)
      assert.isTrue(yield* fs.exists(`${home}/.claude-personal/plugins/cache`))
    }),
  )

  it.effect("account add never shares a login file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home } = yield* Sandbox
      for (const share of [".credentials.json", "settings.json,.claude.json", ".."]) {
        const result = yield* juggler(["account", "add", "second", "--share", share])
        assert.strictEqual(result.code, 2)
        assert.match(result.stderr, /dot files such as \.credentials\.json hold a login and are never shared/)
      }
      assert.isFalse(yield* fs.exists(`${home}/.claude-second`))
      const names = dataOf(AccountRows, yield* juggler(["account", "list", "--json"])).map((a) => a.name)
      assert.notInclude(names, "second")
    }),
  )

  it.effect("account add --dir default adds the login in ~/.claude after init found none there", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* juggler(["account", "remove", "default"])).code, 0)

      const added = yield* juggler(["account", "add", "main", "--dir", "default"])
      assert.strictEqual(added.code, 0, added.stderr)
      assert.strictEqual(
        added.stdout,
        "added main  ~/.claude\nTo sign in: run claude in a terminal and type /login\n",
      )
      const rows = dataOf(AccountRows, yield* juggler(["account", "list", "--json"]))
      assert.deepInclude(rows, { name: "main", dir: "default", login: true })

      const again = yield* juggler(["account", "add", "other", "--dir", "~/.claude"])
      assert.strictEqual(again.code, 2)
      assert.strictEqual(again.stderr, "juggler: ~/.claude already belongs to account main\n")
    }),
  )

  it.effect("account add compares directories by what they resolve to and keeps an existing mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home } = yield* Sandbox
      yield* fs.symlink(`${home}/.claude`, `${home}/cc`)
      const alias = yield* juggler(["account", "add", "alias", "--dir", "~/cc"])
      assert.strictEqual(alias.code, 2)
      assert.strictEqual(alias.stderr, "juggler: ~/.claude already belongs to account main\n")

      yield* fs.makeDirectory(`${home}/project`)
      yield* fs.chmod(`${home}/project`, 0o755)
      const project = yield* juggler(["account", "add", "project", "--dir", "~/project"])
      assert.strictEqual(project.code, 0, project.stderr)
      assert.include(project.stderr, "other users can open ~/project")
      assert.strictEqual((yield* fs.stat(`${home}/project`)).mode & 0o777, 0o755)
    }),
  )

  it.effect("account add --provider codex makes a CODEX_HOME and init finds Codex and agy logins", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { home } = yield* Sandbox
      const added = yield* juggler(["account", "add", "gpt", "--provider", "codex"])
      assert.strictEqual(added.code, 0, added.stderr)
      assert.strictEqual(
        added.stdout,
        `added gpt  ~/.codex-gpt\nTo sign in: run CODEX_HOME=${home}/.codex-gpt codex login\n`,
      )
      assert.deepStrictEqual(yield* fs.readDirectory(`${home}/.codex-gpt`), [])
      const shared = yield* juggler(["account", "add", "gpt2", "--provider", "codex", "--share", "CLAUDE.md"])
      assert.strictEqual(shared.code, 2)

      yield* fs.writeFileString(`${home}/.codex-gpt/auth.json`, "{}")
      yield* fs.makeDirectory(`${home}/.gemini/antigravity-cli`, { recursive: true })
      yield* fs.writeFileString(`${home}/.gemini/antigravity-cli/antigravity-oauth-token`, "x")
      const init = yield* juggler(["init", "--force"])
      assert.strictEqual(init.code, 0, init.stderr)
      const Rows = Schema.Array(
        Schema.Struct({ name: Schema.String, provider: Schema.String, dir: Schema.String }),
      )
      const rows = dataOf(Rows, yield* juggler(["account", "list", "--json"]))
      assert.deepInclude(rows, { name: "gpt", provider: "codex", dir: `${home}/.codex-gpt` })
      assert.deepInclude(rows, { name: "agy", provider: "agy", dir: "default" })
    }),
  )
})
