import { NodeServices } from "@effect/platform-node"
import { Effect, FileSystem, Layer, Path, type Scope } from "effect"
import { Account, Ceilings } from "#domain/Domain.ts"
import type { Location } from "#services/ConfigFile.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Paths } from "#services/Paths.ts"

export const example = `
[routing]
strategy = "ordered"
fallback_model = "sonnet"

[routing.pins]
ci = "work"
"nightly build" = "spare"

[limits]
max_session_pct = 90
max_weekly_pct = 97.5
max_model_pct = 90
slow_session_pct = 75

[models.opus]
max_pct = 85

[models.haiku]
deny = true

[daemon]
interval = 120
stale_after = 900

[keepalive]
enabled = false
model = "sonnet"
claude = "/opt/claude/bin/claude"

[alerts]
near_full_pct = 85
command = 'notify-send juggler "$JUGGLER_ALERT"'

[[accounts]]
name = "work"
dir = "default"

[[accounts]]
name = "personal"
dir = "~/.claude-personal"
weight = 2
max_weekly_pct = 80

[[accounts]]
name = "spare"
dir = "/srv/claude/spare"
enabled = false
`

export const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-config-" })
  const configFile = path.join(home, ".config", "juggler", "config.toml")
  const paths = Layer.succeed(
    Paths,
    Paths.of({
      home,
      configFile,
      stateDir: path.join(home, ".local", "state", "juggler"),
      claudeHome: path.join(home, ".claude"),
    }),
  )
  const store = yield* Effect.provide(
    Effect.gen(function* () {
      return yield* ConfigStore
    }),
    ConfigStore.layer.pipe(Layer.provide(paths)),
  )
  const write = (text: string) =>
    fs
      .makeDirectory(path.dirname(configFile), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(configFile, text)), Effect.orDie)
  const loadText = (text: string) => write(text).pipe(Effect.andThen(store.load))
  const at: Location = { path, home, claudeHome: path.join(home, ".claude") }
  return { fs, path, home, configFile, store, write, loadText, at }
})

export const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.provide(NodeServices.layer))

export const account = (name: string, dir: string) =>
  new Account({ name, dir, weight: 1, enabled: true, ceilings: Ceilings.defaults })
