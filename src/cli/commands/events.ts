import { Console, Effect, Schema } from "effect"
import { Command, Flag } from "effect/cli"
import { JugglerEvent } from "#domain/Domain.ts"
import * as Layers from "#cli/Layers.ts"
import { stamp } from "#domain/Format.ts"
import { jsonFlag, printJson, table } from "#cli/Output.ts"
import { StateStore } from "#services/StateStore.ts"

const Events = Schema.Struct({ events: Schema.Array(JugglerEvent) })

export const events = Command.make(
  "events",
  {
    limit: Flag.Int("limit").pipe(
      Flag.withAlias("n"),
      Flag.withDescription("How many of the latest events to show"),
      Flag.withDefault(20),
    ),
    json: jsonFlag,
  },
  Effect.fn("cli.events")(function* ({ limit, json }) {
    const list = yield* (yield* StateStore).events(limit)
    if (json) return yield* printJson(Events, { events: list })
    if (list.length === 0) return yield* Console.error("juggler: no events yet")
    yield* Console.log(
      table(list.map((event) => [stamp(event.at), event.level, event.account ?? "-", event.message])),
    )
  }),
).pipe(
  Command.withShortDescription("Recent alerts and events"),
  Command.withDescription("Recent events, oldest first: alerts, probe failures, token refreshes, markers."),
  Command.provide(Layers.state),
)
