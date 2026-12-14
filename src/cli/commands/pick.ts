import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import { Decision } from "#domain/Domain.ts"
import * as Layers from "#cli/Layers.ts"
import { shellQuote } from "#domain/Format.ts"
import { jsonFlag, printJson, UsageError } from "#cli/Output.ts"
import { resolve } from "#routing/Router.ts"
import { Provider } from "#domain/Provider.ts"
import { decisionEnv, routeRequest } from "#services/AccountEnv.ts"
import { Paths } from "#services/Paths.ts"
import { routeInput } from "#services/RouteInput.ts"

export const clientFlag = Flag.String("client").pipe(
  Flag.withDescription("A stable caller name; the same client keeps landing on the same account"),
  Flag.optional,
)

export const modelFlag = Flag.String("model").pipe(
  Flag.withDescription(
    "Model id or alias, for example opus, gpt-6.3-astra or gemini-4-neon-high; for Claude, default ANTHROPIC_MODEL when set",
  ),
  Flag.optional,
)

export const providerFlag = Flag.Literals("provider", Provider.literals).pipe(
  Flag.withDescription("claude, codex or agy; default: the provider of --model's family, else claude"),
  Flag.optional,
)

// The caller's shell already has the real HOME.
const environment = (decision: Decision, home: string) =>
  Object.entries(decisionEnv(decision, home)).filter(([key]) => key !== "HOME")

const envLines = (decision: Decision, home: string): string =>
  environment(decision, home)
    .flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${value}`]))
    .join("\n")

const shellLines = (decision: Decision, home: string): string => {
  const entries = environment(decision, home)
  const unset = entries.flatMap(([key, value]) => (value === undefined ? [key] : []))
  return [
    ...entries.flatMap(([key, value]) => (value === undefined ? [] : [`export ${key}=${shellQuote(value)}`])),
    ...(unset.length === 0 ? [] : [`unset ${unset.join(" ")}`]),
  ].join("\n")
}

const humanLine = (decision: Decision, showProvider: boolean): string => {
  const provider = showProvider ? `  ${decision.provider}` : ""
  const model = decision.model === null ? "" : `  model ${decision.model}`
  return `${decision.account}${provider}${model}  ${decision.why}`
}

export const pick = Command.make(
  "pick",
  {
    client: clientFlag,
    model: modelFlag,
    provider: providerFlag,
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
    const request = yield* routeRequest(
      Option.getOrNull(input.client),
      Option.getOrNull(input.model),
      Option.getOrNull(input.provider),
    )
    const routed = yield* routeInput
    const decision = yield* Effect.fromResult(resolve(routed, request))
    if (input.json) return yield* printJson(Decision, decision)
    // An agy account is a HOME of its own, which must not leak into the caller's shell or env file.
    if ((input.env || input.shell) && decision.provider === "agy") {
      return yield* new UsageError({
        message: "--env and --shell would change HOME for an agy account; start it with juggler run",
      })
    }
    const { home } = yield* Paths
    if (input.env) return yield* Console.log(envLines(decision, home))
    if (input.shell) return yield* Console.log(shellLines(decision, home))
    const showProvider = new Set(routed.config.accounts.map((account) => account.provider)).size > 1
    yield* Console.log(humanLine(decision, showProvider))
  }),
).pipe(
  Command.withShortDescription("Show the account a new session would use"),
  Command.withDescription(
    "Show which account a new session would start on, without starting one. Exits with 3 when no " +
      "account is open, after saying why for each one.",
  ),
  Command.withExamples([
    { command: "juggler pick --model opus" },
    { command: "juggler pick --model gpt-6.3-astra --json", description: "A Codex account" },
    {
      command: 'eval "$(juggler pick --client nightly --shell)"',
      description: "Use the decision in a script",
    },
  ]),
  Command.provide(Layers.routing),
)
