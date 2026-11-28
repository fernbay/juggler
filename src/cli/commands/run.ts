import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { clientFlag, modelFlag } from "#cli/commands/pick.ts"
import * as Layers from "#cli/Layers.ts"
import { ExitCode } from "#cli/Output.ts"
import { Launcher } from "#services/Launcher.ts"

export const run = Command.make(
  "run",
  {
    client: clientFlag,
    model: modelFlag,
    wait: Flag.Boolean("wait").pipe(
      Flag.withDescription("When no account is open, check again every minute instead of exiting with 3"),
      Flag.withDefault(false),
    ),
    command: Argument.String("command").pipe(
      Argument.withDescription("The command to start, after --; default claude"),
      Argument.variadic(),
    ),
  },
  Effect.fn("cli.run")(function* (input) {
    const launcher = yield* Launcher
    const code = yield* launcher.run({
      client: Option.getOrNull(input.client),
      model: Option.getOrNull(input.model),
      wait: input.wait,
      command: input.command,
    })
    if (code !== 0) return yield* new ExitCode({ code })
  }),
).pipe(
  Command.withShortDescription("Start Claude Code (or any command) as the best account"),
  Command.withDescription(
    "Start a command (default claude) signed in as the picked account: CLAUDE_CONFIG_DIR, " +
      "ANTHROPIC_MODEL and JUGGLER_ACCOUNT are set, API key variables are removed, and the exit code " +
      "is passed through.",
  ),
  Command.withExamples([
    { command: "juggler run", description: "Interactive Claude Code on the best account now" },
    { command: 'juggler run --client nightly --model opus -- claude -p "Run the tests"' },
  ]),
  Command.provide(Layers.launcher),
)
