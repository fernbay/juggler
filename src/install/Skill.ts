import { Context, Effect, FileSystem, Layer, Path } from "effect"
import { InstallError } from "#domain/Errors.ts"
import { Paths } from "#services/Paths.ts"

const SKILL_FILE = ["plugin", "skills", "juggler", "SKILL.md"] as const

const fail = (message: string) => new InstallError({ message })

export interface SkillReport {
  readonly source: string
  readonly file: string
}

export class SkillInstaller extends Context.Service<
  SkillInstaller,
  {
    readonly install: (dir: string | null) => Effect.Effect<SkillReport, InstallError>
  }
>()("juggler/SkillInstaller") {
  static readonly layerFor = (moduleUrl: string) =>
    Layer.effect(
      SkillInstaller,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { claudeHome } = yield* Paths

        const packageRoot: (dir: string) => Effect.Effect<string, InstallError> = Effect.fnUntraced(
          function* (dir) {
            if (yield* fs.exists(path.join(dir, "package.json")).pipe(Effect.orElseSucceed(() => false)))
              return dir
            const parent = path.dirname(dir)
            if (parent === dir) {
              return yield* fail(
                "this build of juggler does not include the skill; download SKILL.md from the GitHub release into ~/.claude/skills/juggler/",
              )
            }
            return yield* packageRoot(parent)
          },
        )

        const install = Effect.fn("SkillInstaller.install")(function* (dir: string | null) {
          const here = yield* path
            .fromFileUrl(new URL(moduleUrl))
            .pipe(Effect.mapError(() => fail("this build of juggler cannot locate its own files")))
          const source = path.join(yield* packageRoot(path.dirname(here)), ...SKILL_FILE)
          const text = yield* fs
            .readFileString(source)
            .pipe(Effect.mapError((error) => fail(`could not read ${source}: ${error.message}`)))
          const target = dir === null ? path.join(claudeHome, "skills", "juggler") : path.resolve(dir)
          const file = path.join(target, "SKILL.md")
          yield* fs.makeDirectory(target, { recursive: true }).pipe(
            Effect.andThen(fs.writeFileString(file, text)),
            Effect.mapError((error) => fail(`could not write ${file}: ${error.message}`)),
          )
          return { source, file }
        })

        return SkillInstaller.of({ install })
      }),
    )

  static readonly layer = SkillInstaller.layerFor(import.meta.url)
}
