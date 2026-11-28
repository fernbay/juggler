import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { Decision } from "#domain/Domain.ts"
import * as Layers from "#cli/Layers.ts"
import { shellQuote } from "#domain/Format.ts"
import { jsonFlag, printJson, UsageError } from "#cli/Output.ts"
import { resolve } from "#routing/Router.ts"
import { decisionEnv, requestedModel } from "#services/AccountEnv.ts"
import { routeInput } from "#services/RouteInput.ts"

export const clientFlag = Flag.String("client").pipe(
  Flag.withDescription("A stable caller name; the same client keeps landing on the same account"),
  Flag.optional,
)

export const modelFlag = Flag.String("model").pipe(
  Flag.withDescription("Model id or alias, for example opus or sonnet; default ANTHROPIC_MODEL when set"),
  Flag.optional,
)

const environment = (decision: Decision) => Object.entries(decisionEnv(decision))

const envLines = (decision: Decision): string =>
  environment(decision)
    .flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${value}`]))
    .join("\n")

const shellLines = (decision: Decision): string => {
  const entries = environment(decision)
  const unset = entries.flatMap(([key, value]) => (value === undefined ? [key] : []))
  return [
    ...entries.flatMap(([key, value]) => (value === undefined ? [] : [`export ${key}=${shellQuote(value)}`])),
    ...(unset.length === 0 ? [] : [`unset ${unset.join(" ")}`]),
  ].join("\n")
}

const humanLine = (decision: Decision): string => {
  const model = decision.model === null ? "" : `  model ${decision.model}`
  return `${decision.account}${model}  ${decision.why}`
}

export const pick = Command.make(
  "pick",
  {
    client: clientFlag,
    model: modelFlag,
    json: jsonFlag,
    env: Flag.Boolean("env").pipe(
      Flag.withDescription("Print KEY=value lines for an env file"),
      Flag.withDefault(false),
    ),
    shell: Flag.Boolean("shell").pipe(
      Flag.withDescription('Print export and unset lines for eval "$(juggler pick --shell)"'),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("cli.pick")(function* (input) {
    if ([input.json, input.env, input.shell].filter(Boolean).length > 1) {
      return yield* new UsageError({ message: "choose one of --json, --env and --shell" })
    }
    const model = yield* requestedModel(Option.getOrNull(input.model))
    const decision = yield* Effect.fromResult(
      resolve(yield* routeInput, { client: Option.getOrNull(input.client), model }),
    )
    if (input.json) return yield* printJson(Decision, decision)
    if (input.env) return yield* Console.log(envLines(decision))
    if (input.shell) return yield* Console.log(shellLines(decision))
    yield* Console.log(humanLine(decision))
  }),
).pipe(
  Command.withShortDescription("Show the account a new session would use"),
  Command.withDescription(
    "Show which account a new session would start on, without starting one. Exits with 3 when no " +
      "account is open, after saying why for each one.",
  ),
  Command.withExamples([
    { command: "juggler pick --model opus" },
    {
      command: 'eval "$(juggler pick --client nightly --shell)"',
      description: "Use the decision in a script",
    },
  ]),
  Command.provide(Layers.routing),
)
