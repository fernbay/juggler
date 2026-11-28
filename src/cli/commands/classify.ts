import { Console, Effect, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { jsonFlag, printJson } from "#cli/Output.ts"
import { classifyLog } from "#limits/LimitMessage.ts"

const Classification = Schema.Struct({
  kind: Schema.Literals(["limit", "config", "none"]),
  line: Schema.NullOr(Schema.String),
})

export const classify = Command.make(
  "classify",
  {
    log: Argument.FileText("log").pipe(Argument.withDescription("A finished session's output")),
    seconds: Flag.Finite("seconds").pipe(
      Flag.withDescription("How long the session ran; a long session that recovered is not limited"),
      Flag.withDefault(0),
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.classify")(function* (input) {
    const result = classifyLog(input.log, input.seconds)
    if (input.json) return yield* printJson(Classification, result)
    yield* Console.log(result.line === null ? result.kind : `${result.kind} ${result.line}`)
  }),
).pipe(
  Command.withShortDescription("Tell whether a session log ended on a usage limit"),
  Command.withDescription(
    "Read a finished session's log and print limit <line> when it ended on a usage limit, " +
      "config <line> for a bad model or command setting, or none.",
  ),
  Command.withExamples([{ command: "juggler classify session.log --seconds 95" }]),
)
