import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { Ceilings, JugglerConfig, ModelRule } from "#domain/Domain.ts"
import { render } from "#services/ConfigRender.ts"
import { account, example, run, setup } from "#test/support/Config.ts"

describe("ConfigStore defaults", () => {
  it.effect("fills every key from the defaults", () =>
    run(
      Effect.gen(function* () {
        const { store, configFile, loadText } = yield* setup
        const config = yield* loadText('[[accounts]]\nname = "work"\ndir = "default"\n')
        assert.strictEqual(config.path, configFile)
        assert.strictEqual(config.strategy, "balance")
        assert.isNull(config.fallbackModel)
        assert.deepStrictEqual(config.pins, {})
        assert.deepStrictEqual(config.models, {})
        assert.deepStrictEqual(config.defaults, Ceilings.defaults)
        assert.strictEqual(config.interval, 180)
        assert.strictEqual(config.staleAfter, 1800)
        assert.deepStrictEqual(config.keepalive, { enabled: true, model: "haiku", claude: "claude" })
        assert.deepStrictEqual(config.commands, { claude: "claude", codex: "codex", agy: "agy" })
        assert.deepStrictEqual(config.alerts, { nearFullPct: 90, command: null })
        assert.deepStrictEqual(config.accounts, [account("work", "default")])
        assert.deepStrictEqual(config, store.initial([account("work", "default")]))
      }),
    ),
  )

  it.effect("reads providers and commands, and lets accounts of different providers share a dir", () =>
    run(
      Effect.gen(function* () {
        const { loadText, home, store } = yield* setup
        const config = yield* loadText(
          [
            "[commands]",
            'claude = "/opt/claude"',
            'codex = "/opt/codex"',
            "[[accounts]]",
            'name = "plan"',
            'dir = "default"',
            "[[accounts]]",
            'name = "gpt"',
            'provider = "codex"',
            'dir = "default"',
            "[[accounts]]",
            'name = "g"',
            'provider = "agy"',
            'dir = "~/.agy-g"',
            "[[accounts]]",
            'name = "g-claude"',
            'dir = "~/.agy-g"',
            "",
          ].join("\n"),
        )
        assert.deepStrictEqual(
          config.accounts.map((a) => [a.name, a.provider, a.dir]),
          [
            ["plan", "claude", "default"],
            ["gpt", "codex", "default"],
            ["g", "agy", `${home}/.agy-g`],
            ["g-claude", "claude", `${home}/.agy-g`],
          ],
        )
        assert.deepStrictEqual(config.commands, { claude: "/opt/claude", codex: "/opt/codex", agy: "agy" })
        // keepalive starts the same Claude Code as run unless it names its own.
        assert.strictEqual(config.keepalive.claude, "/opt/claude")
        yield* store.save(config)
        assert.deepStrictEqual(yield* store.load, config)
      }),
    ),
  )

  it.effect("accepts an empty file", () =>
    run(
      Effect.gen(function* () {
        const { store, loadText } = yield* setup
        assert.deepStrictEqual(yield* loadText(""), store.initial([]))
      }),
    ),
  )

  it.effect("applies [limits] to accounts and lets an account override one ceiling", () =>
    run(
      Effect.gen(function* () {
        const { home, loadText } = yield* setup
        const config = yield* loadText(example)
        const [work, personal, spare] = config.accounts
        assert.deepStrictEqual(
          config.defaults,
          new Ceilings({ session: 90, weekly: 97.5, model: 90, slowSession: 75 }),
        )
        assert.deepStrictEqual(work?.ceilings, config.defaults)
        assert.deepStrictEqual(personal?.ceilings, new Ceilings({ ...config.defaults, weekly: 80 }))
        assert.strictEqual(personal?.dir, `${home}/.claude-personal`)
        assert.strictEqual(personal?.weight, 2)
        assert.strictEqual(spare?.dir, "/srv/claude/spare")
        assert.isFalse(spare?.enabled)
        assert.deepStrictEqual(config.models, {
          opus: new ModelRule({ maxPct: 85, deny: false }),
          haiku: new ModelRule({ maxPct: null, deny: true }),
        })
        assert.deepStrictEqual(config.pins, { ci: "work", "nightly build": "spare" })
        assert.strictEqual(config.alerts.command, 'notify-send juggler "$JUGGLER_ALERT"')
      }),
    ),
  )
})

describe("ConfigStore round trip", () => {
  it.effect("save then load returns the same config and the same text", () =>
    run(
      Effect.gen(function* () {
        const { store, loadText, at } = yield* setup
        const original = yield* loadText(example)
        yield* store.save(original)
        const reloaded = yield* store.load
        assert.deepStrictEqual(reloaded, original)
        assert.strictEqual(render(reloaded, at), render(original, at))
      }),
    ),
  )

  it.effect("round-trips the initial config, with or without accounts", () =>
    run(
      Effect.gen(function* () {
        const { home, store } = yield* setup
        for (const accounts of [[], [account("work", "default"), account("home", `${home}/.claude-home`)]]) {
          const config = store.initial(accounts)
          yield* store.save(config)
          assert.deepStrictEqual(yield* store.load, config)
        }
      }),
    ),
  )

  it.effect("writes dirs under the home directory with ~ and only overridden account limits", () =>
    run(
      Effect.gen(function* () {
        const { loadText, at } = yield* setup
        const text = render(yield* loadText(example), at)
        assert.match(
          text,
          /^# juggler configuration\. Every key is described in https:\/\/github\.com\/rollhome\/juggler\/blob\/v\d+\.\d+\.\d+\S*\/docs\/configuration\.md$/m,
        )
        assert.include(text, 'dir = "~/.claude-personal"')
        assert.include(text, 'dir = "/srv/claude/spare"')
        assert.strictEqual(text.match(/^max_weekly_pct = /gm)?.length, 2)
        assert.include(text, '"nightly build" = "spare"')
      }),
    ),
  )
})

describe("ConfigStore save", () => {
  it.effect("writes the file 0600, keeps the previous one as .bak and leaves no temporary file", () =>
    run(
      Effect.gen(function* () {
        const { fs, path, store, configFile, write } = yield* setup
        assert.isFalse(yield* store.exists)
        yield* write(example)
        assert.isTrue(yield* store.exists)
        yield* store.save(store.initial([]))
        const mode = (file: string) => Effect.map(fs.stat(file), (info) => info.mode & 0o777)
        assert.strictEqual(yield* mode(configFile), 0o600)
        assert.strictEqual(yield* mode(`${configFile}.bak`), 0o600)
        assert.strictEqual(yield* fs.readFileString(`${configFile}.bak`), example)
        assert.deepStrictEqual((yield* fs.readDirectory(path.dirname(configFile))).toSorted(), [
          "config.toml",
          "config.toml.bak",
        ])
      }),
    ),
  )

  it.effect("writes through a linked config file and keeps the link", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, configFile, home, write, at } = yield* setup
        yield* write(example)
        const real = `${home}/dotfiles/config.toml`
        yield* fs.makeDirectory(`${home}/dotfiles`)
        yield* fs.rename(configFile, real)
        yield* fs.symlink(real, configFile)
        yield* store.save(store.initial([]))
        assert.strictEqual(yield* fs.readLink(configFile), real)
        assert.strictEqual(yield* fs.readFileString(real), render(store.initial([]), at))
      }),
    ),
  )

  it.live("keeps every change when several commands change the config at once", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, configFile, home } = yield* setup
        yield* store.save(store.initial([]))
        const names = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]
        yield* Effect.forEach(
          names,
          (name) =>
            store.locked(
              Effect.gen(function* () {
                const config = yield* store.load
                yield* Effect.yieldNow
                const accounts = [...config.accounts, account(name, `${home}/.claude-${name}`)]
                yield* store.save(new JugglerConfig({ ...config, accounts }))
              }),
            ),
          { concurrency: "unbounded" },
        )
        const saved = (yield* store.load).accounts.map((a) => a.name)
        assert.deepStrictEqual(saved.toSorted(), names)
        assert.isFalse(yield* fs.exists(`${configFile}.lock`))
      }),
    ),
  )

  it.effect("refuses a config that load would reject and leaves the file alone", () =>
    run(
      Effect.gen(function* () {
        const { fs, store, configFile, write } = yield* setup
        yield* write(example)
        const broken = new JugglerConfig({ ...store.initial([]), pins: { ci: "work" } })
        const error = yield* Effect.flip(store.save(broken))
        assert.include(error.message, 'routing.pins.ci: no account is named "work"')
        assert.strictEqual(yield* fs.readFileString(configFile), example)
      }),
    ),
  )
})
