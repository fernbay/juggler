import { Effect, Layer, Logger, Result, Schema } from "effect"
import { McpProtocol, McpServer, Tool, Toolkit } from "effect/ai"
import pkg from "#package.json" with { type: "json" }
import { Decision, JugglerEvent } from "#domain/Domain.ts"
import { ConfigError, NoRoute, StateError } from "#domain/Errors.ts"
import { Provider } from "#domain/Provider.ts"
import { resolve } from "#routing/Router.ts"
import { Status, statusOf } from "#routing/Status.ts"
import type { ConfigStore } from "#services/ConfigStore.ts"
import type { Credentials } from "#services/Credentials.ts"
import { routeInput } from "#services/RouteInput.ts"
import { StateStore } from "#services/StateStore.ts"

const DEFAULT_EVENTS = 20

const Failure = Schema.Union([ConfigError, StateError, NoRoute])

const JugglerTools = Toolkit.make(
  Tool.make("juggler_status", {
    description:
      "Every account juggler routes to (Claude, Codex and Antigravity): usage windows (percent and reset time), whether it is open for new sessions and why, its share among its provider's accounts, and how long ago the daemon last probed.",
    success: Status,
    failure: Failure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("juggler_pick", {
    description:
      "The account juggler would start a session on right now, without starting one. Fails with the reason for every account when none is open.",
    parameters: Schema.Struct({
      client: Schema.optional(Schema.String).annotate({
        description: "A stable caller name; the same client keeps landing on the same account",
      }),
      model: Schema.optional(Schema.String).annotate({
        description: "A model id or alias, e.g. opus or gpt-6.3-astra",
      }),
      provider: Schema.optional(Provider).annotate({
        description: "claude, codex or agy; default: the provider of the model's family, else claude",
      }),
    }),
    success: Decision,
    failure: Failure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.OpenWorld, false),
  Tool.make("juggler_events", {
    description: "Recent juggler events (probe failures, limits, alerts), oldest first.",
    parameters: Schema.Struct({
      limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
        description: `How many events to return (default ${DEFAULT_EVENTS})`,
      }),
    }),
    success: Schema.Struct({ events: Schema.Array(JugglerEvent) }),
    failure: Failure,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.OpenWorld, false),
)

// An MCP client only sees the error message, so it carries every account's reason.
const explain = (noRoute: NoRoute): NoRoute =>
  new NoRoute({
    model: noRoute.model,
    verdicts: noRoute.verdicts,
    message: [noRoute.message, ...noRoute.verdicts.map((v) => `${v.account}: ${v.why}`)].join("; "),
  })

const JugglerToolsLive = JugglerTools.toLayer(
  Effect.gen(function* () {
    const store = yield* StateStore
    const context = yield* Effect.context<ConfigStore | StateStore | Credentials>()
    const currentInput = routeInput.pipe(Effect.provideContext(context))

    return JugglerTools.of({
      juggler_status: Effect.fn("McpServer.status")(function* () {
        return statusOf(yield* currentInput)
      }),
      juggler_pick: Effect.fn("McpServer.pick")(function* ({ client, model, provider }) {
        const decision = resolve(yield* currentInput, {
          client: client ?? null,
          model: model ?? null,
          provider: provider ?? null,
        })
        return yield* Result.match(decision, {
          onSuccess: Effect.succeed,
          onFailure: (noRoute) => Effect.fail(explain(noRoute)),
        })
      }),
      juggler_events: Effect.fn("McpServer.events")(function* ({ limit }) {
        return { events: yield* store.events(limit ?? DEFAULT_EVENTS) }
      }),
    })
  }),
)

export const registrations = McpServer.toolkit(JugglerTools).pipe(Layer.provide(JugglerToolsLive))

const protocols = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
  McpProtocol.v2024_11_05,
] as const

export const layer = McpServer.layerStdio({
  name: "juggler",
  version: pkg.version,
  protocols,
  registrations,
}).pipe(
  // stdout carries the protocol, so log lines must never land there.
  Layer.provide(Layer.succeed(Logger.LogToStderr, true)),
)
