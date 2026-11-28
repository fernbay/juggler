import { Effect } from "effect"
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli"
import pkg from "#package.json" with { type: "json" }
import { account } from "#cli/commands/account.ts"
import { classify } from "#cli/commands/classify.ts"
import { daemon, tick } from "#cli/commands/daemon.ts"
import { doctor } from "#cli/commands/doctor.ts"
import { events } from "#cli/commands/events.ts"
import { init } from "#cli/commands/init.ts"
import { limited } from "#cli/commands/limited.ts"
import { mcp } from "#cli/commands/mcp.ts"
import { pick } from "#cli/commands/pick.ts"
import { run } from "#cli/commands/run.ts"
import { service } from "#cli/commands/service.ts"
import { skill } from "#cli/commands/skill.ts"
import { status } from "#cli/commands/status.ts"
import { statusline } from "#cli/commands/statusline.ts"
import { presenter, report } from "#cli/Output.ts"

export const cli = Command.make("juggler").pipe(
  Command.withDescription(
    "Route Claude Code sessions across several Claude subscriptions by live usage. Commands that " +
      'print data take --json and print {"juggler": 1, "data": ...}. Exit codes: 1 error, 2 usage, ' +
      "3 no account open. juggler run exits with its command's code once the command has started; " +
      "1, 2 and 3 are juggler's own only when it starts nothing.",
  ),
  Command.withSubcommands([
    { group: "Setup", commands: [init, account, doctor] },
    { group: "Sessions", commands: [status, pick, run, limited, classify] },
    { group: "Background", commands: [daemon, tick, events, service] },
    { group: "Claude Code", commands: [statusline, mcp, skill] },
  ]),
)

export const main = Command.run(cli, { version: pkg.version }).pipe(
  Effect.provide(CliOutput.layerPresenter(presenter)),
  // No --wizard: juggler is scripted and its prompts are untested. --log-level is kept for juggler mcp.
  Effect.provide(
    CliConfig.layer({
      builtIns: [GlobalFlag.Help, GlobalFlag.Version, GlobalFlag.Completions, GlobalFlag.LogLevel],
    }),
  ),
  Effect.catchCause(report),
)
