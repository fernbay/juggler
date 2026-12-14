import { Cause, Console, Effect, Predicate, Runtime, Schema } from "effect"
import { CliError, CliOutput, Flag } from "effect/cli"
import { type Account, DEFAULT_DIR } from "#domain/Domain.ts"
import { ConfigError, CredentialsError, DaemonRunning, isNoRoute } from "#domain/Errors.ts"
import { providers } from "#domain/Provider.ts"
import { shellQuote } from "#domain/Format.ts"

export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

export class ExitCode extends Schema.TaggedError<ExitCode>()("ExitCode", {
  code: Schema.Int,
}) {
  override get [Runtime.errorExitCode]() {
    return this.code
  }
  override get [Runtime.errorReported]() {
    return false
  }
}

export const EXIT_ERROR = 1
const EXIT_USAGE = 2
const EXIT_NO_ROUTE = 3

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription('Print {"juggler": 1, "data": ...} instead of text'),
  Flag.withDefault(false),
)

export const printJson = <A, I>(schema: Schema.Codec<A, I>, data: A) =>
  Schema.encodeEffect(
    Schema.fromJsonString(Schema.Struct({ juggler: Schema.Literal(1), data: schema }), { space: 2 }),
  )({ juggler: 1, data }).pipe(Effect.orDie, Effect.flatMap(Console.log))

export const table = (rows: ReadonlyArray<ReadonlyArray<string>>): string => {
  const widths: Array<number> = []
  for (const row of rows) row.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)))
  return rows
    .map((row) =>
      row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
        .join("  ")
        .trimEnd(),
    )
    .join("\n")
}

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`

export const loginStep = (account: Pick<Account, "provider" | "dir">): string => {
  const set =
    account.dir === DEFAULT_DIR ? "" : `${providers[account.provider].dirVar}=${shellQuote(account.dir)} `
  switch (account.provider) {
    case "claude":
      return `run ${set}claude in a terminal and type /login`
    case "codex":
      return `run ${set}codex login`
    case "agy":
      return `run ${set}agy in a terminal and sign in`
  }
}

export const presenter: CliOutput.Presenter = {
  present: (event) =>
    Predicate.isTagged(event, "InvalidInvocation")
      ? Effect.gen(function* () {
          for (const error of event.errors) yield* Console.error(`juggler: ${error.message}`)
          yield* Console.error(`Run ${event.commandPath.join(" ")} --help for usage.`)
        })
      : CliOutput.defaultPresenter.present(event),
}

const isConfigError = Schema.is(ConfigError)
const isCredentialsError = Schema.is(CredentialsError)
const isDaemonRunning = Schema.is(DaemonRunning)
const isUsageError = Schema.is(UsageError)
const isExitCode = Schema.is(ExitCode)

const sentence = (error: unknown): string => {
  if (isConfigError(error)) {
    return error.message.includes(error.path) ? error.message : `${error.path}: ${error.message}`
  }
  if (isCredentialsError(error)) return `${error.account}: ${error.message}`
  if (isDaemonRunning(error)) return `another juggler daemon is running (${error.lockPath})`
  if (Predicate.hasProperty(error, "message") && Predicate.isString(error.message) && error.message !== "") {
    return error.message
  }
  return "unexpected error"
}

const exitCodeOf = (error: unknown): number => {
  if (isExitCode(error)) return error.code
  if (CliError.isCliError(error)) {
    return Predicate.isTagged(error, "ShowHelp") && error.errors.length === 0 ? 0 : EXIT_USAGE
  }
  if (isNoRoute(error)) return EXIT_NO_ROUTE
  return isUsageError(error) ? EXIT_USAGE : EXIT_ERROR
}

// Command.run has already printed help and parse errors; everything else gets one sentence here.
const describe = (error: unknown): Effect.Effect<void> => {
  if (isExitCode(error) || CliError.isCliError(error)) return Effect.void
  const lines = [`juggler: ${sentence(error)}`]
  if (isNoRoute(error)) lines.push(table(error.verdicts.map((v) => [`  ${v.account}`, v.why])))
  return Console.error(lines.join("\n"))
}

export const report = <E>(cause: Cause.Cause<E>): Effect.Effect<never, ExitCode> => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt
  const error = Cause.squash(cause)
  return describe(error).pipe(Effect.andThen(Effect.fail(new ExitCode({ code: exitCodeOf(error) }))))
}
