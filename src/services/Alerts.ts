import { Clock, Context, Effect, Layer, type Scope } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type EventLevel, JugglerEvent, StateFile } from "#domain/Domain.ts"
import type { StateError } from "#domain/Errors.ts"
import { withoutOverrides } from "#services/AccountEnv.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { StateStore } from "#services/StateStore.ts"

export class Alerts extends Context.Service<
  Alerts,
  {
    readonly emit: (
      level: EventLevel,
      account: string | null,
      message: string,
    ) => Effect.Effect<void, StateError>
    readonly once: (
      key: string,
      periodMillis: number,
      level: EventLevel,
      account: string | null,
      message: string,
    ) => Effect.Effect<boolean, StateError>
  }
>()("juggler/Alerts") {
  static readonly layer = Layer.effect(
    Alerts,
    Effect.gen(function* () {
      const store = yield* StateStore
      const configStore = yield* ConfigStore
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const scope: Scope.Scope = yield* Effect.scope

      const append = Effect.fnUntraced(function* (
        level: EventLevel,
        account: string | null,
        message: string,
      ) {
        const at = yield* Clock.currentTimeMillis
        yield* store.appendEvent(new JugglerEvent({ at, level, account, message }))
      })

      // The child is unref'd so it outlives a one-shot `juggler tick`; the fiber only watches its exit.
      const runCommand = (command: string, text: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(command, {
                shell: true,
                env: { ...withoutOverrides, JUGGLER_ALERT: text },
                extendEnv: true,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              }),
            )
            yield* handle.unref
            const code = yield* handle.exitCode
            if (code !== 0) yield* append("warn", null, `alert command exited with code ${code}`)
          }),
        ).pipe(
          Effect.catchTag("PlatformError", () => append("warn", null, "could not run the alert command")),
          Effect.ignore,
          Effect.forkIn(scope),
        )

      const emit = Effect.fn("Alerts.emit")(function* (
        level: EventLevel,
        account: string | null,
        message: string,
      ) {
        yield* append(level, account, message)
        if (level !== "alert") return
        const command = yield* configStore.load.pipe(
          Effect.map((config) => config.alerts.command),
          Effect.orElseSucceed(() => null),
        )
        if (command !== null)
          yield* runCommand(command, account === null ? message : `${account}: ${message}`)
      })

      const once = Effect.fn("Alerts.once")(function* (
        key: string,
        periodMillis: number,
        level: EventLevel,
        account: string | null,
        message: string,
      ) {
        const now = yield* Clock.currentTimeMillis
        let due = false
        yield* store.update((state) => {
          const last = state.alerted[key]
          due = last === undefined || now - last >= periodMillis
          return due ? new StateFile({ ...state, alerted: { ...state.alerted, [key]: now } }) : state
        })
        if (due) yield* emit(level, account, message)
        return due
      })

      return Alerts.of({ emit, once })
    }),
  )
}
