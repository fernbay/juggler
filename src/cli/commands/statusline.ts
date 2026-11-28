import { Command } from "effect/cli"
import * as Layers from "#cli/Layers.ts"
import { print } from "#statusline/Statusline.ts"

export const statusline = Command.make("statusline", {}, () => print).pipe(
  Command.withShortDescription("One line for Claude Code's status line"),
  Command.withDescription(
    "Print one line for Claude Code's statusLine setting, such as: juggler work* 72% wk  personal 37% wk",
  ),
  Command.provide(Layers.state),
)
