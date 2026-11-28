import { pathToFileURL } from "node:url"
import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path, type Scope } from "effect"
import { SkillInstaller } from "#install/Skill.ts"
import { Paths } from "#services/Paths.ts"
import { failureMessage } from "#test/support/Checks.ts"

type InstallerLayer = Layer.Layer<SkillInstaller, never, Paths | FileSystem.FileSystem | Path.Path>

const setup = Effect.fn(function* (layer: (home: string) => InstallerLayer) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-skill-" })
  const claudeHome = path.join(home, ".claude")
  const paths = Layer.succeed(
    Paths,
    Paths.of({
      home,
      configFile: path.join(home, "config.toml"),
      stateDir: path.join(home, "state"),
      claudeHome,
    }),
  )
  const installer = yield* Effect.provide(
    Effect.gen(function* () {
      return yield* SkillInstaller
    }),
    layer(home).pipe(Layer.provide(paths)),
  )
  return { fs, path, home, claudeHome, installer }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const fakePackage = (home: string) => {
  const root = `${home}/pkg`
  return { root, layer: SkillInstaller.layerFor(pathToFileURL(`${root}/dist/juggler.js`).href) }
}

const writePackage = Effect.fn(function* (root: string, skill: string | null) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(`${root}/dist`, { recursive: true })
  yield* fs.writeFileString(`${root}/package.json`, "{}")
  if (skill !== null) {
    yield* fs.makeDirectory(`${root}/plugin/skills/juggler`, { recursive: true })
    yield* fs.writeFileString(`${root}/plugin/skills/juggler/SKILL.md`, skill)
  }
})

describe("SkillInstaller", () => {
  it.effect("copies this package's skill into ~/.claude/skills/juggler", () =>
    run(
      Effect.gen(function* () {
        const { fs, path, claudeHome, installer } = yield* setup(() => SkillInstaller.layer)
        const report = yield* installer.install(null)
        assert.strictEqual(report.file, path.join(claudeHome, "skills", "juggler", "SKILL.md"))
        assert.strictEqual(report.source, path.resolve("plugin/skills/juggler/SKILL.md"))
        assert.strictEqual(yield* fs.readFileString(report.file), yield* fs.readFileString(report.source))
      }),
    ),
  )

  it.effect("finds the package root from a bundle in a subdirectory and honours --dir", () =>
    run(
      Effect.gen(function* () {
        const { fs, home, installer } = yield* setup((dir) => fakePackage(dir).layer)
        yield* writePackage(fakePackage(home).root, "skill v2\n")
        yield* fs.makeDirectory(`${home}/target`, { recursive: true })
        yield* fs.writeFileString(`${home}/target/SKILL.md`, "skill v1\n")

        const report = yield* installer.install(`${home}/target`)
        assert.strictEqual(report.source, `${home}/pkg/plugin/skills/juggler/SKILL.md`)
        assert.strictEqual(yield* fs.readFileString(`${home}/target/SKILL.md`), "skill v2\n")
      }),
    ),
  )

  it.effect("fails plainly when the package has no skill", () =>
    run(
      Effect.gen(function* () {
        const { fs, home, claudeHome, installer } = yield* setup((dir) => fakePackage(dir).layer)
        yield* writePackage(fakePackage(home).root, null)
        assert.match(
          failureMessage(yield* Effect.exit(installer.install(null))),
          /could not read .*SKILL\.md/,
        )
        assert.isFalse(yield* fs.exists(`${claudeHome}/skills`))
      }),
    ),
  )
})
