import { Console, Effect, FileSystem, Option, Path, Record, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Account, AccountName, DEFAULT_DIR, JugglerConfig } from "#domain/Domain.ts"
import * as Layers from "#cli/Layers.ts"
import { tilde } from "#domain/Format.ts"
import { Provider, providers } from "#domain/Provider.ts"
import { jsonFlag, loginStep, printJson, table, UsageError } from "#cli/Output.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"
import { defaultHome } from "#services/ConfigFile.ts"

const SHARED_FILES = ["CLAUDE.md", "settings.json", "agents", "commands", "skills", "plugins"] as const
const SHARED_DIRS: ReadonlySet<string> = new Set(["agents", "commands", "skills", "plugins"])

const AccountRow = Schema.Struct({ ...Account.fields, login: Schema.Boolean })

const Added = Schema.Struct({
  account: Account,
  linked: Schema.Array(Schema.String),
  login: Schema.String,
})

// Dot files such as .credentials.json and .claude.json hold the login and the account's identity.
const SharedName = Schema.String.check(Schema.isPattern(/^[^./\\][^/\\]*$/))
const decodeShared = Schema.decodeUnknownOption(Schema.Array(SharedName))

const nameArg = Argument.String("name").pipe(
  Argument.withDescription("Account name: letters, digits, - and _, up to 32 characters"),
  Argument.withSchema(AccountName),
)

const loadOrStart = Effect.gen(function* () {
  const configs = yield* ConfigStore
  return (yield* configs.exists) ? yield* configs.load : configs.initial([])
})

const parseShare = (raw: Option.Option<string>) => {
  if (Option.isNone(raw)) return Effect.succeed<ReadonlyArray<string>>(SHARED_FILES)
  const names = raw.value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "")
  return Option.match(decodeShared(names), {
    onNone: () =>
      Effect.fail(
        new UsageError({
          message:
            "--share takes file names in ~/.claude, comma separated; dot files such as .credentials.json " +
            "hold a login and are never shared",
        }),
      ),
    onSome: Effect.succeed,
  })
}

// A missing shared directory or settings.json is created in ~/.claude first, so that a plugin or skill
// installed there later reaches every account through its link.
const createSource = (fs: FileSystem.FileSystem, name: string, source: string) => {
  if (SHARED_DIRS.has(name)) return fs.makeDirectory(source, { recursive: true, mode: 0o700 })
  if (name !== "settings.json") return Effect.void
  return fs
    .writeFileString(source, "{}\n", { flag: "wx", mode: 0o600 })
    .pipe(Effect.catchReason("PlatformError", "AlreadyExists", () => Effect.void))
}

const linkShared = Effect.fnUntraced(function* (from: string, to: string, names: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const linked: Array<string> = []
  yield* fs.makeDirectory(from, { recursive: true, mode: 0o700 })
  for (const name of names) {
    const source = path.join(from, name)
    const target = path.join(to, name)
    yield* createSource(fs, name, source)
    if (!(yield* fs.exists(source))) continue
    // exists follows links, so a dangling link already in place is caught by readLink.
    const present = (yield* fs.exists(target)) || Option.isSome(yield* Effect.option(fs.readLink(target)))
    if (present) continue
    yield* fs.symlink(source, target)
    linked.push(name)
  }
  return linked
})

const add = Command.make(
  "add",
  {
    name: nameArg,
    provider: Flag.Literals("provider", Provider.literals).pipe(
      Flag.withDescription("claude, codex or agy"),
      Flag.withDefault("claude"),
    ),
    dir: Flag.String("dir").pipe(
      Flag.withDescription(
        'The account\'s directory (default ~/.claude-<name>, ~/.codex-<name> or ~/.agy-<name>); "default" adds the login the CLI uses without one',
      ),
      Flag.optional,
    ),
    share: Flag.String("share").pipe(
      Flag.withDescription(
        `Comma-separated files to link from ~/.claude into a claude account (default ${SHARED_FILES.join(",")})`,
      ),
      Flag.optional,
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.account.add")(function* (input) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const paths = yield* Paths
    const configs = yield* ConfigStore
    const { provider } = input
    if (provider !== "claude" && Option.isSome(input.share)) {
      return yield* new UsageError({
        message: "--share links Claude Code files; leave it out for codex and agy",
      })
    }
    const shared = yield* parseShare(input.share)
    const home = defaultHome(provider, { path, home: paths.home })

    const resolved = Option.match(input.dir, {
      onNone: () => path.join(paths.home, `${providers[provider].prefix}${input.name}`),
      onSome: (raw) =>
        raw === DEFAULT_DIR
          ? DEFAULT_DIR
          : path.resolve(raw.startsWith("~/") ? path.join(paths.home, raw.slice(2)) : raw),
    })
    // A link to a directory shares its login, so directories are compared by what they resolve to.
    const realOf = (candidate: string) => {
      const target = candidate === DEFAULT_DIR ? home : candidate
      return fs.realPath(target).pipe(Effect.orElseSucceed(() => target))
    }
    const real = yield* realOf(resolved)
    const dir = real === (yield* realOf(DEFAULT_DIR)) ? DEFAULT_DIR : resolved
    const shown = (candidate: string) => tilde(candidate === DEFAULT_DIR ? home : candidate, paths.home)

    const { account, linked } = yield* configs.locked(
      Effect.gen(function* () {
        const config = yield* loadOrStart
        if (config.accounts.some((existing) => existing.name === input.name)) {
          return yield* new UsageError({ message: `an account named ${input.name} already exists` })
        }
        const owner = yield* Effect.findFirst(
          config.accounts.filter((existing) => existing.provider === provider),
          (existing) => Effect.map(realOf(existing.dir), (existingReal) => existingReal === real),
        )
        if (Option.isSome(owner)) {
          return yield* new UsageError({
            message: `${shown(dir)} already belongs to account ${owner.value.name}`,
          })
        }
        const links: ReadonlyArray<string> =
          dir === DEFAULT_DIR
            ? []
            : yield* Effect.gen(function* () {
                const existed = yield* fs.exists(dir)
                yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 })
                if (!existed) yield* fs.chmod(dir, 0o700)
                else if (((yield* fs.stat(dir)).mode & 0o077) !== 0) {
                  yield* Console.error(
                    `juggler: other users can open ${shown(dir)}; chmod 700 it to keep the login private`,
                  )
                }
                return provider === "claude" ? yield* linkShared(paths.claudeHome, dir, shared) : []
              })
        const added = new Account({
          name: input.name,
          provider,
          dir,
          weight: 1,
          enabled: true,
          ceilings: config.defaults,
        })
        yield* configs.save(new JugglerConfig({ ...config, accounts: [...config.accounts, added] }))
        return { account: added, linked: links }
      }),
    )

    const login = loginStep(account)
    if (input.json) return yield* printJson(Added, { account, linked, login })
    const lines = [`added ${account.name}  ${shown(dir)}`]
    if (dir !== DEFAULT_DIR && provider === "claude") {
      lines.push(
        linked.length === 0 ? "linked nothing from ~/.claude" : `linked ${linked.join(", ")} from ~/.claude`,
      )
    }
    yield* Console.log([...lines, `To sign in: ${login}`].join("\n"))
  }),
).pipe(
  Command.withShortDescription("Create an account directory and print its sign-in step"),
  Command.withDescription(
    "Create a directory for another subscription, add it to the config and print the sign-in step. " +
      "For Claude it links your shared Claude Code files into it from ~/.claude. With --dir default it " +
      "adds the login the CLI uses on its own: ~/.claude, ~/.codex, or for agy your home directory.",
  ),
  Command.withExamples([
    { command: "juggler account add personal", description: "Uses ~/.claude-personal" },
    {
      command: "juggler account add chatgpt --provider codex --dir default",
      description: "The login in ~/.codex",
    },
    { command: "juggler account add team --dir ~/accounts/team --share CLAUDE.md,skills" },
    { command: "juggler account add main --dir default", description: "Adds the login in ~/.claude" },
  ]),
)

const list = Command.make(
  "list",
  { json: jsonFlag },
  Effect.fn("cli.account.list")(function* ({ json }) {
    const path = yield* Path.Path
    const { home } = yield* Paths
    const credentials = yield* Credentials
    const config = yield* (yield* ConfigStore).load
    const rows = yield* Effect.forEach(config.accounts, (account) =>
      Effect.map(credentials.exists(account), (login) => ({ ...account, login })),
    )
    if (json) return yield* printJson(Schema.Array(AccountRow), rows)
    if (rows.length === 0)
      return yield* Console.error("juggler: no accounts; add one with juggler account add <name>")
    yield* Console.log(
      table([
        ["account", "provider", "dir", "weight", "login", ""],
        ...rows.map((row) => [
          row.name,
          row.provider,
          row.dir === DEFAULT_DIR
            ? `default (${tilde(defaultHome(row.provider, { path, home }), home)})`
            : tilde(row.dir, home),
          String(row.weight),
          row.login ? "yes" : "no",
          row.enabled ? "" : "disabled",
        ]),
      ]),
    )
  }),
).pipe(
  Command.withShortDescription("List accounts and whether each has a login"),
  Command.withDescription("List the accounts in the config and whether each has a login."),
)

const remove = Command.make(
  "remove",
  { name: nameArg },
  Effect.fn("cli.account.remove")(function* ({ name }) {
    const { home } = yield* Paths
    const configs = yield* ConfigStore
    const account = yield* configs.locked(
      Effect.gen(function* () {
        const config = yield* configs.load
        const found = config.accounts.find((candidate) => candidate.name === name)
        if (found === undefined) return yield* new UsageError({ message: `no account is named ${name}` })
        yield* configs.save(
          new JugglerConfig({
            ...config,
            accounts: config.accounts.filter((candidate) => candidate !== found),
            pins: Record.filter(config.pins, (pinned) => pinned !== name),
          }),
        )
        return found
      }),
    )
    const left = account.dir === DEFAULT_DIR ? "" : `; ${tilde(account.dir, home)} was left in place`
    yield* Console.error(`juggler: removed ${name}${left}`)
  }),
).pipe(
  Command.withShortDescription("Remove an account from the config"),
  Command.withDescription("Remove an account (and pins to it) from the config. Its directory is kept."),
)

export const account = Command.make("account").pipe(
  Command.withShortDescription("Add, list or remove accounts"),
  Command.withDescription("Add, list or remove the subscriptions juggler routes between."),
  Command.withSubcommands([add, list, remove]),
  Command.provide(Layers.routing),
)
