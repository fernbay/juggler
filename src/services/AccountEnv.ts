import { Config, Console, Effect, Option } from "effect"
import { type Account, DEFAULT_DIR, type Decision } from "#domain/Domain.ts"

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

export const accountEnv = (account: Pick<Account, "name" | "dir">): Env => ({
  ...withoutOverrides,
  CLAUDE_CONFIG_DIR: account.dir === DEFAULT_DIR ? undefined : account.dir,
  JUGGLER_ACCOUNT: account.name,
})

export const decisionEnv = (decision: Decision): Env => {
  const env = accountEnv({ name: decision.account, dir: decision.dir })
  return decision.model === null ? env : { ...env, ANTHROPIC_MODEL: decision.model }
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
export const requestedModel = Effect.fnUntraced(function* (flag: string | null) {
  if (flag !== null) return flag
  const inherited = yield* Config.option(Config.String("ANTHROPIC_MODEL")).pipe(
    Effect.map(Option.map((value) => value.trim())),
    Effect.map(Option.filter((value) => value.length > 0)),
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  if (Option.isNone(inherited)) return null
  yield* Console.error(`juggler: routing for ${inherited.value} from ANTHROPIC_MODEL`)
  return inherited.value
})
