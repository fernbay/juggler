import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { clientFlag, modelFlag, providerFlag } from "#cli/commands/pick.ts"
import * as Layers from "#cli/Layers.ts"
import { ExitCode } from "#cli/Output.ts"
import { Launcher } from "#services/Launcher.ts"

export const run = Command.make(
  "run",
  {
    client: clientFlag,
    model: modelFlag,
    provider: providerFlag,
    wait: Flag.Boolean("wait").pipe(
      Flag.withDescription("When no account is open, check again every minute instead of exiting with 3"),
      Flag.withDefault(false),
    ),
    command: Argument.String("command").pipe(
      Argument.withDescription(
        "The command to start, after --; default the provider's command from [commands]",
      ),
      Argument.variadic(),
    ),
  },
  Effect.fn("cli.run")(function* (input) {
    const launcher = yield* Launcher
    const code = yield* launcher.run({
      client: Option.getOrNull(input.client),
      model: Option.getOrNull(input.model),
      provider: Option.getOrNull(input.provider),
      wait: input.wait,
      command: input.command,
    })
    if (code !== 0) return yield* new ExitCode({ code })
  }),
).pipe(
  Command.withShortDescription("Start a session (or any command) on the account juggler picks"),
  Command.withDescription(
    "Start a command signed in as the picked account, and pass its exit code through. The account's " +
      "directory is set in CLAUDE_CONFIG_DIR, CODEX_HOME or HOME, and JUGGLER_ACCOUNT names it. For " +
      "Claude, ANTHROPIC_MODEL carries the model and API key variables are removed. Without a command, " +
      "juggler starts the provider's own CLI, with --model for codex and agy.",
  ),
  Command.withExamples([
    { command: "juggler run", description: "Interactive Claude Code on the picked account" },
    { command: 'juggler run --client nightly --model opus -- claude -p "Run the tests"' },
    { command: "juggler run --model gpt-6.3-astra", description: "Codex on the picked ChatGPT account" },
  ]),
  Command.provide(Layers.launcher),
)
