import { Console, Effect, Schema } from "effect"
import { Command } from "effect/cli"
import * as Layers from "#cli/Layers.ts"
import { tilde } from "#domain/Format.ts"
import { jsonFlag, printJson } from "#cli/Output.ts"
import { type ServiceReport, ServiceInstaller } from "#install/Service.ts"
import { Paths } from "#services/Paths.ts"

const Report = Schema.Struct({
  manager: Schema.Literals(["systemd", "launchd"]),
  file: Schema.String,
  installed: Schema.Boolean,
  running: Schema.Boolean,
  state: Schema.String,
  notes: Schema.Array(Schema.String),
})

const show = Effect.fnUntraced(function* (report: ServiceReport, json: boolean) {
  if (json) return yield* printJson(Report, report)
  const { home } = yield* Paths
  const installed = report.installed ? "installed" : "not installed"
  yield* Console.log(`${report.manager}  ${tilde(report.file, home)}  ${installed}, ${report.state}`)
  for (const note of report.notes) yield* Console.error(`juggler: ${note}`)
})

const action = (name: "install" | "uninstall" | "status", description: string) =>
  Command.make(
    name,
    { json: jsonFlag },
    Effect.fn(`cli.service.${name}`)(function* ({ json }) {
      const installer = yield* ServiceInstaller
      yield* show(yield* installer[name], json)
    }),
  ).pipe(Command.withDescription(description))

export const service = Command.make("service").pipe(
  Command.withShortDescription("Install or inspect the daemon service"),
  Command.withDescription(
    "Run juggler daemon in the background under systemd --user (Linux) or launchd (macOS).",
  ),
  Command.withSubcommands([
    action("install", "Install and start the daemon service; it starts again at login."),
    action("uninstall", "Stop the daemon service and remove its unit file."),
    action("status", "Show whether the daemon service is installed and running."),
  ]),
  Command.provide(ServiceInstaller.layer),
  Command.provide(Layers.config),
)
