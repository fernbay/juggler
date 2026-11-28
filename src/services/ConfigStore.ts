import { Context, Effect, FileSystem, Layer, Path, Predicate } from "effect"
import type { Account, JugglerConfig } from "#domain/Domain.ts"
import { ConfigError } from "#domain/Errors.ts"
import * as ConfigFile from "#services/ConfigFile.ts"
import { render } from "#services/ConfigRender.ts"
import { uniqueId, withFileLock } from "#services/FileLock.ts"
import { Paths } from "#services/Paths.ts"

export class ConfigStore extends Context.Service<
  ConfigStore,
  {
    readonly exists: Effect.Effect<boolean>
    readonly load: Effect.Effect<JugglerConfig, ConfigError>
    readonly save: (config: JugglerConfig) => Effect.Effect<void, ConfigError>
    readonly locked: <A, E, R>(change: Effect.Effect<A, E, R>) => Effect.Effect<A, E | ConfigError, R>
    readonly initial: (accounts: ReadonlyArray<Account>) => JugglerConfig
  }
>()("juggler/ConfigStore") {
  static readonly layer = Layer.effect(
    ConfigStore,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const paths = yield* Paths
      const at: ConfigFile.Location = { path, home: paths.home, claudeHome: paths.claudeHome }
      const file = paths.configFile

      const load = fs.readFileString(file).pipe(
        Effect.mapError(
          (error) =>
            new ConfigError({
              path: file,
              message: Predicate.isTagged(error.reason, "NotFound")
                ? "no config file; run juggler init"
                : `cannot read: ${error.message}`,
            }),
        ),
        Effect.flatMap((text) => ConfigFile.decode(file, text, at)),
        Effect.withSpan("ConfigStore.load"),
      )

      const save = Effect.fn("ConfigStore.save")(function* (config: JugglerConfig) {
        const text = render(config, at)
        // Refuse to write what load would reject, so a bad change never replaces a working file.
        yield* ConfigFile.decode(config.path, text, at)
        // A linked config (from a dotfiles manager, say) is replaced where it really lives.
        const target = yield* fs.realPath(config.path).pipe(Effect.orElseSucceed(() => config.path))
        const temporary = `${target}.${yield* uniqueId}.tmp`
        const backup = `${target}.bak`
        yield* Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 })
          yield* fs.writeFileString(temporary, text, { flag: "wx", mode: 0o600 })
          yield* fs.chmod(temporary, 0o600)
          if (yield* fs.exists(target)) {
            yield* fs.copyFile(target, backup)
            yield* fs.chmod(backup, 0o600)
          }
          yield* fs.rename(temporary, target)
        }).pipe(
          Effect.onError(() => Effect.ignore(fs.remove(temporary, { force: true }))),
          Effect.mapError(
            (error) => new ConfigError({ path: target, message: `cannot write: ${error.message}` }),
          ),
        )
      })

      // Commands that load, change and save the config hold this, so concurrent ones never drop each
      // other's changes.
      const locked = Effect.fnUntraced(
        function* <A, E, R>(change: Effect.Effect<A, E, R>) {
          yield* fs
            .makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
            .pipe(
              Effect.mapError(
                (error) => new ConfigError({ path: file, message: `cannot write: ${error.message}` }),
              ),
            )
          return yield* withFileLock(
            `${file}.lock`,
            change,
            (error) =>
              new ConfigError({
                path: file,
                message: error.held
                  ? "the config is locked by another juggler command"
                  : "cannot lock the config",
              }),
          )
        },
        Effect.provideService(FileSystem.FileSystem, fs),
      )

      return ConfigStore.of({
        exists: fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
        load,
        save,
        locked,
        initial: (accounts) => ConfigFile.initial(file, accounts),
      })
    }),
  )
}
