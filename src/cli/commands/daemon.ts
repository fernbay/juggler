import { Command } from "effect/cli"
import * as Layers from "#cli/Layers.ts"
import { Daemon } from "#services/Daemon.ts"

export const daemon = Command.make("daemon", {}, () => Daemon.use((service) => service.run)).pipe(
  Command.withShortDescription("Probe every account in the background until stopped"),
  Command.withDescription(
    "Probe every account on the configured interval, keep idle logins fresh, clear markers and " +
      "raise alerts, until stopped. Only one daemon runs at a time.",
  ),
  Command.provide(Layers.daemon),
)

export const tick = Command.make("tick", {}, () => Daemon.use((service) => service.tick)).pipe(
  Command.withShortDescription("Run one pass of the daemon"),
  Command.withDescription("Run one pass of the daemon now, for use from your own scheduler."),
  Command.provide(Layers.daemon),
)
