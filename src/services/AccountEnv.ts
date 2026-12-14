import { Config, Console, Effect, Option } from "effect"
import { type Account, DEFAULT_DIR, type Decision } from "#domain/Domain.ts"
import { providerOf } from "#domain/Model.ts"
import { type Provider, providers } from "#domain/Provider.ts"

// Claude Code prefers these over the account's own login, so the session would run on another account.
// CLAUDE_SECURESTORAGE_CONFIG_DIR picks the directory and Keychain entry the login is stored under.
const OVERRIDING_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_UNIX_SOCKET",
  "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
] as const

// These send the session to another provider, where no subscription's usage applies. Claude Code
// reads them as on for 1, true, yes or on.
const PROVIDER_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_VERTEX",
] as const

export type Env = Record<string, string | undefined>

export const withoutOverrides: Env = Object.fromEntries(OVERRIDING_VARS.map((name) => [name, undefined]))

// The keepalive session inherits the daemon's environment, where a provider switch would keep the
// refresh from reaching the subscription login.
export const withoutProviders: Env = Object.fromEntries(PROVIDER_VARS.map((name) => [name, undefined]))

// HOME is set to the real home for every session because juggler may run inside an agy session,
// whose HOME is the agy account's directory. The default Claude and Codex accounts leave their
// variable unset (see configuration.md for why Claude Code needs that).
export const dirEnv = (account: Pick<Account, "provider" | "dir">, home: string): Env => {
  const isDefault = account.dir === DEFAULT_DIR
  if (account.provider === "agy") return { HOME: isDefault ? home : account.dir, JUGGLER_HOME: home }
  return { HOME: home, [providers[account.provider].dirVar]: isDefault ? undefined : account.dir }
}

export const accountEnv = (account: Pick<Account, "name" | "provider" | "dir">, home: string): Env => ({
  ...(account.provider === "claude" ? withoutOverrides : {}),
  ...dirEnv(account, home),
  JUGGLER_ACCOUNT: account.name,
})

// Codex and agy take the model only as a --model argument, which juggler run adds to their command.
export const decisionEnv = (decision: Decision, home: string): Env => {
  const env = accountEnv({ name: decision.account, provider: decision.provider, dir: decision.dir }, home)
  return decision.model === null || decision.provider !== "claude"
    ? env
    : { ...env, ANTHROPIC_MODEL: decision.model }
}

const setVars = (names: ReadonlyArray<string>, isSet: (value: string) => boolean) =>
  Effect.filter(names, (name) =>
    Config.option(Config.String(name)).pipe(
      Effect.map(Option.exists(isSet)),
      Effect.orElseSucceed(() => false),
    ),
  )

export const overriddenVars = setVars(OVERRIDING_VARS, (value) => value.length > 0)

export const providerVars = setVars(PROVIDER_VARS, (value) =>
  ["1", "true", "yes", "on"].includes(value.trim().toLowerCase()),
)

// Claude Code takes the model from --model, then ANTHROPIC_MODEL, then settings.json. Routing for the
// inherited variable keeps the model's ceilings and deny in force for the session that runs it.
const inheritedModel = Effect.gen(function* () {
  const inherited = yield* Config.option(Config.String("ANTHROPIC_MODEL")).pipe(
    Effect.map(Option.map((value) => value.trim())),
    Effect.map(Option.filter((value) => value.length > 0)),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  if (Option.isNone(inherited)) return null
  yield* Console.error(`juggler: routing for ${inherited.value} from ANTHROPIC_MODEL`)
  return inherited.value
})

// Without --provider, a --model picks its family's provider, and no model means Claude Code.
export const routeRequest = Effect.fnUntraced(function* (
  client: string | null,
  model: string | null,
  provider: Provider | null,
) {
  if (model !== null) return { client, model, provider: provider ?? providerOf(model) }
  const chosen = provider ?? "claude"
  return { client, model: chosen === "claude" ? yield* inheritedModel : null, provider: chosen }
})
