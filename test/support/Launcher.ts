import { NodeServices } from "@effect/platform-node"
import { Clock, Console, Context, Effect, FileSystem, Layer, Path, Redacted, type Scope } from "effect"
import {
  Account,
  Ceilings,
  DEFAULT_DIR,
  JugglerConfig,
  type Reading,
  StateFile,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { DAY } from "#domain/Format.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { type LaunchRequest, Launcher } from "#services/Launcher.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

const makeConfig = (accounts: ReadonlyArray<Account>, command = "claude", codex = "codex") =>
  new JugglerConfig({
    path: "/unused/config.toml",
    accounts,
    strategy: "balance",
    fallbackModel: null,
    pins: {},
    models: {},
    defaults: Ceilings.defaults,
    interval: 60,
    staleAfter: 1800,
    keepalive: { enabled: false, model: "haiku", claude: "claude" },
    commands: { claude: command, codex, agy: "agy" },
    alerts: { nearFullPct: 90, command: null },
  })

export const weekly = (at: number, pct: number) =>
  new Usage({
    at,
    session: null,
    weekly: new UsageWindow({ pct, resetsAt: at + 3 * DAY }),
    models: {},
    locked: false,
  })

const ENV_LINES = [
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "JUGGLER_ACCOUNT",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const

export const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-launcher-" })
  const out = path.join(home, "session.txt")

  const command = path.join(home, "fake-claude")
  yield* fs.writeFileString(
    command,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" ${ENV_LINES.map((name) => `"\${${name}-unset}"`).join(" ")} > '${out}'`,
      'exit "${1:-0}"',
      "",
    ].join("\n"),
  )
  yield* fs.chmod(command, 0o755)
  const codex = path.join(home, "codex")
  yield* fs.symlink(command, codex)

  const work = new Account({
    name: "work",
    dir: path.join(home, "work"),
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
  })
  const personal = new Account({
    name: "personal",
    dir: DEFAULT_DIR,
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
  })
  const gpt = new Account({
    name: "gpt",
    provider: "codex",
    dir: path.join(home, "gpt"),
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
  })
  const probes: Array<string> = []
  const notices: Array<string> = []

  const stubs = Layer.mergeAll(
    Layer.succeed(Paths, {
      home,
      configFile: path.join(home, "config.toml"),
      stateDir: path.join(home, "state"),
      claudeHome: path.join(home, ".claude"),
    }),
    Layer.succeed(
      ConfigStore,
      ConfigStore.of({
        exists: Effect.succeed(true),
        load: Effect.succeed(makeConfig([work, personal, gpt], command, codex)),
        save: () => Effect.die("unused"),
        locked: (change) => change,
        initial: () => makeConfig([]),
      }),
    ),
    Layer.succeed(
      Credentials,
      Credentials.of({
        read: () =>
          Effect.succeed({
            accessToken: Redacted.make("fake-access-token"),
            expiresAt: null,
            refreshExpiresAt: null,
            subscription: null,
          }),
        exists: () => Effect.succeed(true),
      }),
    ),
    Layer.succeed(
      UsageApi,
      UsageApi.of({
        probe: (account) =>
          Effect.map(Clock.currentTimeMillis, (now): Reading => {
            probes.push(account.name)
            return weekly(now, 99)
          }),
      }),
    ),
  ).pipe(Layer.provideMerge(NodeServices.layer))

  const context = yield* Layer.build(
    Launcher.layer.pipe(Layer.provideMerge(StateStore.layer), Layer.provideMerge(stubs)),
  )
  const launcher = Context.get(context, Launcher)
  const store = Context.get(context, StateStore)

  const console: Console.Console = {
    ...globalThis.console,
    error: (...args: ReadonlyArray<unknown>) => void notices.push(args.join(" ")),
  }
  const launch = (request: Partial<LaunchRequest>) =>
    launcher
      .run({ client: null, model: null, wait: false, command: [command], ...request })
      .pipe(Effect.provideService(Console.Console, console))

  const setReadings = (readings: Record<string, Reading>) =>
    store.update((state) => new StateFile({ ...state, readings }))

  const session = Effect.gen(function* () {
    const [args = "", ...values] = (yield* fs.readFileString(out)).trimEnd().split("\n")
    return { args, env: Object.fromEntries(ENV_LINES.map((name, i) => [name, values[i]])) }
  })

  return {
    fs,
    out,
    command,
    codex,
    work,
    personal,
    gpt,
    store,
    probes,
    notices,
    launch,
    setReadings,
    session,
  }
})

export const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.provide(NodeServices.layer))
