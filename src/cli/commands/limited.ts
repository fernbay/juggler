import { Clock, Console, Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Marker } from "#domain/Domain.ts"
import { HOUR, span, stamp } from "#domain/Format.ts"
import { familyOf } from "#domain/Model.ts"
import { modelFlag } from "#cli/commands/pick.ts"
import * as Layers from "#cli/Layers.ts"
import { jsonFlag, printJson, UsageError } from "#cli/Output.ts"
import { type LimitKind, limitKind, parseStatedReset } from "#limits/LimitMessage.ts"
import { Alerts } from "#services/Alerts.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { StateStore } from "#services/StateStore.ts"

// A stated reset is the minute the window reopens; the extra minute avoids starting a session just before.
const AFTER_STATED_RESET = 60_000
const MAX_REASON = 200

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: HOUR, d: 24 * HOUR }

interface Duration {
  readonly millis: number
  readonly text: string
}

const parseDuration = (raw: string): Option.Option<Duration> => {
  const text = raw.trim()
  const match = /^(\d+(?:\.\d+)?)\s*([smhd])$/.exec(text)
  const unit = match?.[2] === undefined ? undefined : UNITS[match[2]]
  if (match?.[1] === undefined || unit === undefined) return Option.none()
  const millis = Number(match[1]) * unit
  return millis > 0 ? Option.some({ millis, text }) : Option.none()
}

const KIND_TEXT: Record<LimitKind, string> = {
  weekly: "weekly limit",
  five_hour: "5-hour limit",
  credits: "out of credits",
  limit: "usage limit",
}

export const limited = Command.make(
  "limited",
  {
    account: Argument.String("account").pipe(Argument.withDescription("The account that hit a limit")),
    model: modelFlag,
    for: Flag.String("for").pipe(
      Flag.withDescription("How long to avoid the account when the message states no reset (default 1h)"),
      Flag.filterMap(parseDuration, () => "a duration such as 90m, 2h or 1d"),
      Flag.withDefault<Duration>({ millis: HOUR, text: "1h" }),
    ),
    message: Flag.String("message").pipe(
      Flag.withDescription("The limit message Claude Code printed; a reset time in it is honoured"),
      Flag.optional,
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.limited")(function* (input) {
    const config = yield* (yield* ConfigStore).load
    if (!config.accounts.some((account) => account.name === input.account)) {
      return yield* new UsageError({ message: `no account is named ${input.account}` })
    }
    const family = Option.match(input.model, { onNone: () => null, onSome: familyOf })
    if (Option.isSome(input.model) && family === null) {
      return yield* new UsageError({ message: `${input.model.value} is not a model name` })
    }

    const now = yield* Clock.currentTimeMillis
    const message = input.message.pipe(
      Option.map((text) => text.trim().split("\n")[0]?.slice(0, MAX_REASON) ?? ""),
      Option.filter((text) => text !== ""),
    )
    const statedReset = Option.flatMap(message, (text) => parseStatedReset(text, now))
    const until = Option.match(statedReset, {
      onNone: () => now + input.for.millis,
      onSome: (reset) => reset + AFTER_STATED_RESET,
    })
    const marker = new Marker({
      account: input.account,
      family,
      setAt: now,
      until,
      statedReset: Option.getOrNull(statedReset),
      reason: Option.getOrElse(message, () => `marked by hand for ${input.for.text}`),
    })
    yield* (yield* StateStore).setMarker(marker)

    const scope = family ?? "all models"
    const kind = Option.match(message, {
      onNone: () => "by hand",
      onSome: (text) => KIND_TEXT[limitKind(text)],
    })
    const source = Option.isSome(statedReset) ? "stated reset" : "no stated reset"
    yield* (yield* Alerts).emit(
      "warn",
      input.account,
      `${scope} limited until ${stamp(until)} (${kind}, ${source})`,
    )

    if (input.json) return yield* printJson(Marker, marker)
    yield* Console.log(`${input.account}  ${scope} limited for ${span(until - now)}, until ${stamp(until)}`)
  }),
).pipe(
  Command.withShortDescription("Mark an account as limited for a while"),
  Command.withDescription(
    "Record that an account turned a session away, so new sessions avoid it. A reset time stated in " +
      "the message sets the end: a time with a date (resets Mar 14, 3pm) when it is at most eight days " +
      "ahead, a bare time (resets 3pm (Europe/Paris)) when it is at most six hours ahead. Otherwise --for does.",
  ),
  Command.withExamples([
    {
      command:
        'juggler limited personal --message "You\'ve hit your session limit · resets 3pm (Europe/Paris)"',
    },
    { command: "juggler limited work --model opus --for 2h" },
  ]),
  Command.provide(Layers.alerts),
)
