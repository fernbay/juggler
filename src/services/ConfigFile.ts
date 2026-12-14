import { Effect, type Path, Predicate, Schema, SchemaIssue } from "effect"
import { parse, TomlError } from "smol-toml"
import {
  Account,
  AccountName,
  Ceilings,
  DEFAULT_DIR,
  defaultCommands,
  JugglerConfig,
  ModelRule,
  Percent,
  Strategy,
} from "#domain/Domain.ts"
import { ConfigError } from "#domain/Errors.ts"
import { tilde } from "#domain/Format.ts"
import { familyOf } from "#domain/Model.ts"
import { Provider, providers } from "#domain/Provider.ts"

export interface Location {
  readonly path: Path.Path
  readonly home: string
  readonly claudeHome: string
}

const optional = Schema.optionalKey

const LimitKeys = {
  max_session_pct: optional(Percent),
  max_weekly_pct: optional(Percent),
  max_model_pct: optional(Percent),
  slow_session_pct: optional(Percent),
}
type LimitKeys = Schema.Struct.Type<typeof LimitKeys>

const FileSchema = Schema.Struct({
  routing: optional(
    Schema.Struct({
      strategy: optional(Strategy),
      fallback_model: optional(Schema.NonEmptyString),
      pins: optional(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
  limits: optional(Schema.Struct(LimitKeys)),
  models: optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ max_pct: optional(Percent), deny: optional(Schema.Boolean) }),
    ),
  ),
  accounts: optional(
    Schema.Array(
      Schema.Struct({
        name: AccountName,
        provider: optional(Provider),
        dir: Schema.NonEmptyString,
        weight: optional(Account.fields.weight),
        enabled: optional(Schema.Boolean),
        ...LimitKeys,
      }),
    ),
  ),
  daemon: optional(
    Schema.Struct({
      interval: optional(JugglerConfig.fields.interval),
      stale_after: optional(Schema.Int.check(Schema.isGreaterThan(0))),
    }),
  ),
  keepalive: optional(
    Schema.Struct({
      enabled: optional(Schema.Boolean),
      model: optional(Schema.NonEmptyString),
      claude: optional(Schema.NonEmptyString),
    }),
  ),
  commands: optional(
    Schema.Struct({
      claude: optional(Schema.NonEmptyString),
      codex: optional(Schema.NonEmptyString),
      agy: optional(Schema.NonEmptyString),
    }),
  ),
  alerts: optional(
    Schema.Struct({ near_full_pct: optional(Percent), command: optional(Schema.NonEmptyString) }),
  ),
})
type FileSchema = typeof FileSchema.Type

const decodeFile = Schema.decodeUnknownEffect(FileSchema, { onExcessProperty: "error", errors: "all" })

const defaults = {
  strategy: "balance",
  interval: 180,
  staleAfter: 1800,
  keepalive: { enabled: true, model: "haiku", claude: defaultCommands.claude },
  alerts: { nearFullPct: 90, command: null },
} as const

export const limitFields = [
  ["max_session_pct", "session"],
  ["max_weekly_pct", "weekly"],
  ["max_model_pct", "model"],
  ["slow_session_pct", "slowSession"],
] as const

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => {
    if (Predicate.isTagged(issue, "UnexpectedKey")) return "unknown key"
    if (Predicate.isTagged(issue, "MissingKey")) return "missing"
    return SchemaIssue.defaultLeafHook(issue)
  },
})

const keyPath = (segments: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }>): string =>
  segments
    .map((segment) => (Predicate.isObject(segment) ? segment.key : segment))
    .map((key, i) => {
      if (Predicate.isNumber(key)) return `[${key}]`
      const name = String(key)
      const bare = /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name)
      return i === 0 ? bare : `.${bare}`
    })
    .join("")

const tomlMessage = (error: unknown): string => {
  if (!(error instanceof TomlError)) return String(error)
  const reason = error.message.split("\n")[0]?.replace(/^Invalid TOML document: /, "")
  return `line ${error.line}, column ${error.column}: ${reason}`
}

const ceilings = (keys: LimitKeys, base: Ceilings): Ceilings =>
  new Ceilings({
    session: keys.max_session_pct ?? base.session,
    weekly: keys.max_weekly_pct ?? base.weekly,
    model: keys.max_model_pct ?? base.model,
    slowSession: keys.slow_session_pct ?? base.slowSession,
  })

const expandDir = (dir: string, at: Location): string | null => {
  if (dir === DEFAULT_DIR) return dir
  const expanded = dir === "~" || dir.startsWith("~/") ? at.path.join(at.home, dir.slice(1)) : dir
  return at.path.isAbsolute(expanded) ? at.path.resolve(expanded) : null
}

export const defaultHome = (provider: Provider, at: Pick<Location, "path" | "home">): string =>
  at.path.join(at.home, providers[provider].home)

export const accountDir = (
  account: Pick<Account, "provider" | "dir">,
  at: Pick<Location, "path" | "home">,
): string => (account.dir === DEFAULT_DIR ? defaultHome(account.provider, at) : account.dir)

// Two accounts of different providers may share a directory: an agy HOME can hold a Claude login.
const accountProblems = (file: FileSchema, at: Location): Array<string> => {
  const accounts = file.accounts ?? []
  const owners = new Map<string, string>()
  return accounts.flatMap((account, i) => {
    const found: Array<string> = []
    if (accounts.findIndex((other) => other.name === account.name) < i) {
      found.push(`accounts[${i}].name: "${account.name}" is used by an earlier account`)
    }
    const provider = account.provider ?? "claude"
    const dir = expandDir(account.dir, at)
    const key = `${provider}:${dir === DEFAULT_DIR ? defaultHome(provider, at) : dir}`
    const owner = dir === null ? undefined : owners.get(key)
    if (dir === null) {
      found.push(`accounts[${i}].dir: must be "default" or an absolute path, got "${account.dir}"`)
    } else if (dir === defaultHome(provider, at)) {
      found.push(`accounts[${i}].dir: write "default" for ${tilde(dir, at.home)}`)
    } else if (owner !== undefined) {
      found.push(`accounts[${i}].dir: already used by account "${owner}"`)
    } else {
      owners.set(key, account.name)
    }
    return found
  })
}

const problems = (file: FileSchema, at: Location): Array<string> => {
  const names = new Set((file.accounts ?? []).map((account) => account.name))
  const pins = Object.entries(file.routing?.pins ?? {}).flatMap(([client, name]) =>
    names.has(name) ? [] : [`${keyPath(["routing", "pins", client])}: no account is named "${name}"`],
  )
  const models = Object.keys(file.models ?? {}).flatMap((key) => {
    const family = familyOf(key)
    if (family === key) return []
    const hint = family === null ? "is not a model family" : `use the family name "${family}"`
    return [`${keyPath(["models", key])}: ${hint}`]
  })
  const interval = file.daemon?.interval ?? defaults.interval
  const stale =
    (file.daemon?.stale_after ?? defaults.staleAfter) < interval
      ? [`daemon.stale_after: must be at least daemon.interval (${interval})`]
      : []
  return [...accountProblems(file, at), ...pins, ...models, ...stale]
}

const toConfig = (configPath: string, file: FileSchema, at: Location): JugglerConfig => {
  const base = ceilings(file.limits ?? {}, Ceilings.defaults)
  const commands = { ...defaultCommands, ...file.commands }
  return new JugglerConfig({
    path: configPath,
    accounts: (file.accounts ?? []).map(
      (account) =>
        new Account({
          name: account.name,
          provider: account.provider ?? "claude",
          dir: expandDir(account.dir, at) ?? account.dir,
          weight: account.weight ?? 1,
          enabled: account.enabled ?? true,
          ceilings: ceilings(account, base),
        }),
    ),
    strategy: file.routing?.strategy ?? defaults.strategy,
    fallbackModel: file.routing?.fallback_model ?? null,
    pins: file.routing?.pins ?? {},
    models: Object.fromEntries(
      Object.entries(file.models ?? {}).map(([family, rule]) => [
        family,
        new ModelRule({ maxPct: rule.max_pct ?? null, deny: rule.deny ?? false }),
      ]),
    ),
    defaults: base,
    interval: file.daemon?.interval ?? defaults.interval,
    staleAfter: file.daemon?.stale_after ?? defaults.staleAfter,
    keepalive: { ...defaults.keepalive, claude: commands.claude, ...file.keepalive },
    commands,
    alerts: {
      nearFullPct: file.alerts?.near_full_pct ?? defaults.alerts.nearFullPct,
      command: file.alerts?.command ?? null,
    },
  })
}

export const decode = (
  configPath: string,
  text: string,
  at: Location,
): Effect.Effect<JugglerConfig, ConfigError> => {
  const fail = (message: string) => new ConfigError({ path: configPath, message })
  return Effect.try({ try: () => parse(text), catch: (error) => fail(tomlMessage(error)) }).pipe(
    Effect.flatMap((raw) =>
      decodeFile(raw).pipe(
        Effect.mapError((error) =>
          fail(
            formatIssues(error.issue)
              .issues.map((issue) =>
                issue.path?.length ? `${keyPath(issue.path)}: ${issue.message}` : issue.message,
              )
              .join("; "),
          ),
        ),
      ),
    ),
    Effect.flatMap((file) => {
      const found = problems(file, at)
      return found.length > 0
        ? Effect.fail(fail(found.join("; ")))
        : Effect.succeed(toConfig(configPath, file, at))
    }),
  )
}

export const initial = (configPath: string, accounts: ReadonlyArray<Account>): JugglerConfig =>
  new JugglerConfig({
    path: configPath,
    accounts,
    strategy: defaults.strategy,
    fallbackModel: null,
    pins: {},
    models: {},
    defaults: Ceilings.defaults,
    interval: defaults.interval,
    staleAfter: defaults.staleAfter,
    keepalive: defaults.keepalive,
    alerts: defaults.alerts,
  })
