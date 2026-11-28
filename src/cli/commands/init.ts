import { Console, Effect, FileSystem, Path, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { Account, Ceilings, DEFAULT_DIR, isAccountName } from "#domain/Domain.ts"
import { ConfigError } from "#domain/Errors.ts"
import * as Layers from "#cli/Layers.ts"
import { tilde } from "#domain/Format.ts"
import { jsonFlag, plural, printJson, table } from "#cli/Output.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"

const ACCOUNTS_DIR = ".claude-accounts"

const Initialised = Schema.Struct({ path: Schema.String, accounts: Schema.Array(Account) })

interface Candidate {
  readonly name: string
  readonly dir: string
}

const toName = (raw: string) =>
  raw
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 32)

const unique = (candidates: ReadonlyArray<Candidate>): Array<Candidate> => {
  const taken = new Set<string>()
  return candidates.flatMap(({ name, dir }) => {
    let label = toName(name)
    for (let n = 2; taken.has(label); n++) label = `${toName(name).slice(0, 29)}-${n}`
    if (!isAccountName(label)) return []
    taken.add(label)
    return [{ name: label, dir }]
  })
}

const subdirectories = Effect.fnUntraced(function* (dir: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const names = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed((): Array<string> => []))
  const dirs = yield* Effect.filter(names.toSorted(), (name) =>
    fs.stat(path.join(dir, name)).pipe(
      Effect.map((info) => info.type === "Directory"),
      Effect.orElseSucceed(() => false),
    ),
  )
  return dirs.map((name) => ({ name, dir: path.join(dir, name) }))
})

const detect = Effect.gen(function* () {
  const path = yield* Path.Path
  const { home } = yield* Paths
  const credentials = yield* Credentials
  const prefixed = (yield* subdirectories(home)).flatMap(({ name, dir }) =>
    name.startsWith(".claude-") && name !== ACCOUNTS_DIR
      ? [{ name: name.slice(".claude-".length), dir }]
      : [],
  )
  const nested = yield* subdirectories(path.join(home, ACCOUNTS_DIR))
  const accounts = unique([{ name: "default", dir: DEFAULT_DIR }, ...prefixed, ...nested]).map(
    ({ name, dir }) => new Account({ name, dir, weight: 1, enabled: true, ceilings: Ceilings.defaults }),
  )
  return yield* Effect.filter(accounts, (account) => credentials.exists(account))
})

export const init = Command.make(
  "init",
  {
    force: Flag.Boolean("force").pipe(
      Flag.withDescription("Replace an existing config (the old one is kept as config.toml.bak)"),
      Flag.withDefault(false),
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.init")(function* ({ force, json }) {
    const paths = yield* Paths
    const configs = yield* ConfigStore
    const { config, accounts } = yield* configs.locked(
      Effect.gen(function* () {
        if (!force && (yield* configs.exists)) {
          return yield* new ConfigError({
            path: paths.configFile,
            message: "a config already exists; edit it, or pass --force to replace it",
          })
        }
        const detected = yield* detect
        const fresh = configs.initial(detected)
        yield* configs.save(fresh)
        return { config: fresh, accounts: detected }
      }),
    )

    if (json) return yield* printJson(Initialised, { path: config.path, accounts })
    const where = tilde(config.path, paths.home)
    if (accounts.length === 0) {
      return yield* Console.error(
        `juggler: wrote ${where}; found no Claude Code logins. Add one with juggler account add <name>, ` +
          "or after signing in to ~/.claude with juggler account add <name> --dir default",
      )
    }
    yield* Console.log(
      table(
        accounts.map((account) => [
          account.name,
          account.dir === DEFAULT_DIR ? "~/.claude" : tilde(account.dir, paths.home),
        ]),
      ),
    )
    yield* Console.error(`juggler: wrote ${where} with ${plural(accounts.length, "account")}`)
  }),
).pipe(
  Command.withShortDescription("Write a config from the logins already on this machine"),
  Command.withDescription(
    "Write a config with one account for each Claude Code config directory that holds a login: " +
      "~/.claude, ~/.claude-<name> and ~/.claude-accounts/<name>.",
  ),
  Command.provide(Layers.routing),
)
