import { Console, Effect, Option } from "effect"
import { Command, Flag } from "effect/cli"
import * as Layers from "#cli/Layers.ts"
import { SkillInstaller } from "#install/Skill.ts"

const install = Command.make(
  "install",
  {
    dir: Flag.String("dir").pipe(
      Flag.withDescription("Directory to write SKILL.md into (default ~/.claude/skills/juggler)"),
      Flag.optional,
    ),
  },
  Effect.fn("cli.skill.install")(function* ({ dir }) {
    const installed = yield* (yield* SkillInstaller).install(Option.getOrNull(dir))
    yield* Console.log(installed.file)
  }),
).pipe(Command.withDescription("Copy the juggler skill into Claude Code's skills directory."))

export const skill = Command.make("skill").pipe(
  Command.withShortDescription("Install the Claude Code skill"),
  Command.withDescription("Install the Claude Code skill that tells Claude how to use juggler."),
  Command.withSubcommands([install]),
  Command.provide(SkillInstaller.layer),
  Command.provide(Layers.config),
)
