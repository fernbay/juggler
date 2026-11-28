import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer, Path } from "effect"
import { ConfigError } from "#domain/Errors.ts"
import { Paths } from "#services/Paths.ts"

const resolve = (env: Record<string, string>) =>
  Effect.provide(
    Effect.gen(function* () {
      return yield* Paths
    }),
    Paths.layer.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
  )

const tempHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-paths-" })
  const mode = (dir: string) => Effect.map(fs.stat(dir), (info) => info.mode & 0o777)
  return { fs, path, home, mode }
})

describe("Paths.layer", () => {
  it.effect("derives every path from HOME and creates the state directory 0700", () =>
    Effect.gen(function* () {
      const { path, home, mode } = yield* tempHome
      const paths = yield* resolve({ HOME: home })
      assert.strictEqual(paths.home, home)
      assert.strictEqual(paths.configFile, path.join(home, ".config", "juggler", "config.toml"))
      assert.strictEqual(paths.stateDir, path.join(home, ".local", "state", "juggler"))
      assert.strictEqual(paths.claudeHome, path.join(home, ".claude"))
      assert.strictEqual(yield* mode(paths.stateDir), 0o700)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("prefers JUGGLER_CONFIG and JUGGLER_STATE_DIR, then absolute XDG directories", () =>
    Effect.gen(function* () {
      const { path, home } = yield* tempHome
      const explicit = yield* resolve({
        HOME: home,
        JUGGLER_CONFIG: path.join(home, "juggler.toml"),
        JUGGLER_STATE_DIR: path.join(home, "state"),
        XDG_CONFIG_HOME: path.join(home, "xdg-config"),
      })
      assert.strictEqual(explicit.configFile, path.join(home, "juggler.toml"))
      assert.strictEqual(explicit.stateDir, path.join(home, "state"))

      const xdg = yield* resolve({
        HOME: home,
        XDG_CONFIG_HOME: path.join(home, "xdg-config"),
        XDG_STATE_HOME: "relative/state",
      })
      assert.strictEqual(xdg.configFile, path.join(home, "xdg-config", "juggler", "config.toml"))
      assert.strictEqual(xdg.stateDir, path.join(home, ".local", "state", "juggler"))
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("tightens an existing state directory to 0700", () =>
    Effect.gen(function* () {
      const { fs, path, home, mode } = yield* tempHome
      const stateDir = path.join(home, "state")
      yield* fs.makeDirectory(stateDir, { mode: 0o755 })
      yield* resolve({ HOME: home, JUGGLER_STATE_DIR: stateDir })
      assert.strictEqual(yield* mode(stateDir), 0o700)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect("fails with a ConfigError when HOME is not set", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(resolve({}))
      assert.instanceOf(error, ConfigError)
      assert.strictEqual(error.message, "HOME is not set")
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
