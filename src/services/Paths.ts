import { Config, Context, Effect, FileSystem, Layer, Option, Path } from "effect"
import { ConfigError, StateError } from "#domain/Errors.ts"

// A session on an agy account runs with HOME set to the account's directory, and JUGGLER_HOME keeps
// the real one for a juggler started inside it.
const env = Config.all({
  home: Config.NonEmptyString("JUGGLER_HOME").pipe(Config.orElse(() => Config.NonEmptyString("HOME"))),
  configFile: Config.option(Config.NonEmptyString("JUGGLER_CONFIG")),
  stateDir: Config.option(Config.NonEmptyString("JUGGLER_STATE_DIR")),
  xdgConfig: Config.option(Config.NonEmptyString("XDG_CONFIG_HOME")),
  xdgState: Config.option(Config.NonEmptyString("XDG_STATE_HOME")),
})

export class Paths extends Context.Service<
  Paths,
  {
    readonly home: string
    readonly configFile: string
    readonly stateDir: string
    readonly claudeHome: string
  }
>()("juggler/Paths") {
  static readonly layer = Layer.effect(
    Paths,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const vars = yield* env.pipe(
        Effect.mapError(() => new ConfigError({ path: "HOME", message: "HOME is not set" })),
      )
      const home = path.resolve(vars.home)
      // The XDG base directory spec says to ignore relative values.
      const xdg = (value: Option.Option<string>, fallback: string) =>
        Option.filter(value, path.isAbsolute).pipe(Option.getOrElse(() => path.join(home, fallback)))

      const configFile = vars.configFile.pipe(
        Option.map((file) => path.resolve(file)),
        Option.getOrElse(() => path.join(xdg(vars.xdgConfig, ".config"), "juggler", "config.toml")),
      )
      const stateDir = vars.stateDir.pipe(
        Option.map((dir) => path.resolve(dir)),
        Option.getOrElse(() => path.join(xdg(vars.xdgState, ".local/state"), "juggler")),
      )

      yield* fs.makeDirectory(stateDir, { recursive: true, mode: 0o700 }).pipe(
        Effect.andThen(fs.chmod(stateDir, 0o700)),
        Effect.mapError((cause) => new StateError({ message: `cannot create ${stateDir}`, cause })),
      )

      return Paths.of({ home, configFile, stateDir, claudeHome: path.join(home, ".claude") })
    }),
  )
}
