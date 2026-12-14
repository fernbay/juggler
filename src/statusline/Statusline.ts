import { Clock, Config, Console, Effect, Option, Path, Predicate, Schema, Stdio, Stream } from "effect"
import { type Account, DEFAULT_DIR, type JugglerConfig, type StateFile } from "#domain/Domain.ts"
import { pct } from "#domain/Format.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"

const STDIN_TIMEOUT = "1 second"

// The line is for Claude Code, and the current session is matched by CLAUDE_CONFIG_DIR.
const claudeAccounts = (config: JugglerConfig) =>
  config.accounts.filter((account) => account.provider === "claude")

const LiveWindow = Schema.optional(
  Schema.NullOr(Schema.Struct({ used_percentage: Schema.optional(Schema.NullOr(Schema.Number)) })),
)

const ClaudeStatus = Schema.fromJsonString(
  Schema.Struct({
    rate_limits: Schema.optional(
      Schema.NullOr(Schema.Struct({ five_hour: LiveWindow, seven_day: LiveWindow })),
    ),
  }),
)
const decodeStatus = Schema.decodeUnknownOption(ClaudeStatus)

export interface Live {
  readonly session: number | null
  readonly weekly: number | null
}

const noLive: Live = { session: null, weekly: null }

export const parseLive = (text: string): Live =>
  decodeStatus(text).pipe(
    Option.map(({ rate_limits: limits }) => ({
      session: limits?.five_hour?.used_percentage ?? null,
      weekly: limits?.seven_day?.used_percentage ?? null,
    })),
    Option.getOrElse(() => noLive),
  )

const stored = (
  state: StateFile,
  account: string,
  slot: "session" | "weekly",
  now: number,
): number | null => {
  const reading = state.readings[account]
  const window = Predicate.isTagged(reading, "Usage") ? reading[slot] : null
  return window === null || (window.resetsAt !== null && window.resetsAt <= now) ? null : window.pct
}

// The current session's own numbers are newer than the daemon's last probe, so they win.
const segment = (account: Account, state: StateFile, current: boolean, live: Live, now: number): string => {
  const weekly = (current ? live.weekly : null) ?? stored(state, account.name, "weekly", now)
  const parts = [`${account.name}${current ? "*" : ""}`, weekly === null ? "?" : `${pct(weekly)} wk`]
  const session = current ? (live.session ?? stored(state, account.name, "session", now)) : null
  if (session !== null) parts.push(`${pct(session)} 5h`)
  return parts.join(" ")
}

const render = (
  config: JugglerConfig,
  state: StateFile,
  current: string | null,
  live: Live,
  now: number,
): string => {
  const segments = claudeAccounts(config)
    .filter((account) => account.enabled)
    .map((account) => segment(account, state, account.name === current, live, now))
  return `juggler ${segments.join("  ")}`.trimEnd()
}

const readStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  if (yield* stdio.stdinIsTerminal) return ""
  return yield* stdio.stdin.pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.timeoutOption(STDIN_TIMEOUT),
    Effect.map(Option.getOrElse(() => "")),
    Effect.orElseSucceed(() => ""),
  )
})

const currentAccount = Effect.fn("Statusline.currentAccount")(function* (config: JugglerConfig) {
  const path = yield* Path.Path
  const { claudeHome } = yield* Paths
  const dir = yield* Config.option(Config.NonEmptyString("CLAUDE_CONFIG_DIR")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  )
  const resolved = Option.map(dir, (value) => path.resolve(value))
  const target = Option.isNone(resolved) || resolved.value === claudeHome ? DEFAULT_DIR : resolved.value
  return claudeAccounts(config).find((account) => account.dir === target)?.name ?? null
})

export const line = Effect.gen(function* () {
  const configs = yield* ConfigStore
  const store = yield* StateStore
  const input = yield* readStdin
  const config = yield* configs.load
  const state = yield* store.read
  const now = yield* Clock.currentTimeMillis
  return render(config, state, yield* currentAccount(config), parseLive(input), now)
}).pipe(
  Effect.catchTags({
    ConfigError: () => Effect.succeed("juggler: no config"),
    StateError: () => Effect.succeed("juggler: state unreadable"),
  }),
  Effect.withSpan("Statusline.line"),
)

export const print = Effect.flatMap(line, (text) => Console.log(text))
