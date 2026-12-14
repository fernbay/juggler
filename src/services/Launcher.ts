import { constants } from "node:os"
import { basename } from "node:path"
import { Array as Arr, Clock, Console, Context, Effect, Layer, type PlatformError, Predicate } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type Account, type Decision, type JugglerConfig, SessionRecord } from "#domain/Domain.ts"
import { Provider } from "#domain/Provider.ts"
import { type ConfigError, isNoRoute, LaunchError, type NoRoute, type StateError } from "#domain/Errors.ts"
import { type RouteRequest, resolve } from "#routing/Router.ts"
import { decisionEnv, type Env, overriddenVars, providerVars, routeRequest } from "#services/AccountEnv.ts"
import { Paths } from "#services/Paths.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import type { Credentials } from "#services/Credentials.ts"
import { routeInput } from "#services/RouteInput.ts"
import { StateStore, withReading } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

const WAIT_POLL = "60 seconds"
const NO_CLIENT = "-"

export interface LaunchRequest extends RouteRequest {
  readonly wait: boolean
  readonly command: ReadonlyArray<string>
}

// A signalled child fails the exit code with a PlatformError whose cause's message, and only that,
// names the signal.
const exitCodeOf = (error: PlatformError.PlatformError): number => {
  const text = Predicate.isError(error.cause) ? error.cause.message : error.message
  const signal = /signal: '(SIG[A-Z0-9]+)'/.exec(text)?.[1]
  const number =
    signal === undefined
      ? undefined
      : Object.entries(constants.signals).find(([name]) => name === signal)?.[1]
  return number === undefined ? 1 : 128 + number
}

const hasModelFlag = (args: ReadonlyArray<string>) =>
  args.some((arg) => arg === "--model" || arg.startsWith("--model="))

// Codex and agy read the model only from their command line.
const commandOf = (config: JugglerConfig, decision: Decision, given: ReadonlyArray<string>) => {
  if (Arr.isReadonlyArrayNonEmpty(given)) return given
  const model = decision.provider === "claude" || decision.model === null ? [] : ["--model", decision.model]
  return [config.commands[decision.provider], ...model]
}

// One provider's CLI started on another provider's account would run on its own default login, so
// the command decides the provider.
const providerOfCommand = (config: JugglerConfig, command: ReadonlyArray<string>): Provider | null => {
  const [file] = command
  if (file === undefined) return null
  return Provider.literals.find((provider) => basename(config.commands[provider]) === basename(file)) ?? null
}

const ignoreSignal = () => {}

// The terminal sends Ctrl-C to the whole foreground process group, so the child already receives it.
// The runtime's own handler would interrupt this fiber and terminate an interactive session.
const leaveSigintToChild = Effect.acquireRelease(
  Effect.sync(() => {
    const saved = process.listeners("SIGINT")
    process.removeAllListeners("SIGINT")
    process.on("SIGINT", ignoreSignal)
    return saved
  }),
  (saved) =>
    Effect.sync(() => {
      process.removeListener("SIGINT", ignoreSignal)
      for (const listener of saved) process.on("SIGINT", listener)
    }),
)

export class Launcher extends Context.Service<
  Launcher,
  {
    readonly run: (
      request: LaunchRequest,
    ) => Effect.Effect<number, NoRoute | LaunchError | ConfigError | StateError>
  }
>()("juggler/Launcher") {
  static readonly layer = Layer.effect(
    Launcher,
    Effect.gen(function* () {
      const store = yield* StateStore
      const usage = yield* UsageApi
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const { home } = yield* Paths
      const configStore = yield* ConfigStore
      const context = yield* Effect.context<ConfigStore | StateStore | Credentials>()

      const decide = (request: RouteRequest) =>
        routeInput.pipe(
          Effect.flatMap((input) =>
            Effect.map(Effect.fromResult(resolve(input, request)), (decision) => ({ input, decision })),
          ),
          Effect.provideContext(context),
        )

      const waitForRoute = (request: RouteRequest, noRoute: NoRoute) =>
        Console.error(`juggler: ${noRoute.message}; waiting for an account to open`).pipe(
          Effect.andThen(decide(request).pipe(Effect.delay(WAIT_POLL), Effect.retry({ while: isNoRoute }))),
        )

      const route = (request: LaunchRequest) =>
        request.wait
          ? decide(request).pipe(Effect.catchTag("NoRoute", (noRoute) => waitForRoute(request, noRoute)))
          : decide(request)

      const environment = Effect.fnUntraced(function* (decision: Decision) {
        const removed = decision.provider === "claude" ? yield* overriddenVars : []
        if (Arr.isReadonlyArrayNonEmpty(removed)) {
          yield* Console.error(
            `juggler: ignoring ${removed.join(", ")} so the session uses the ${decision.account} login`,
          )
        }
        return decisionEnv(decision, home)
      })

      const spawnChild = (command: ReadonlyArray<string>, env: Env) => {
        const [file = "", ...args] = command
        return Effect.scoped(
          Effect.gen(function* () {
            yield* leaveSigintToChild
            const handle = yield* spawner.spawn(
              ChildProcess.make(file, args, {
                env,
                extendEnv: true,
                stdin: "inherit",
                stdout: "inherit",
                stderr: "inherit",
                // A detached child gets its own process group and could not read the terminal.
                detached: false,
              }),
            )
            return yield* handle.exitCode.pipe(
              Effect.map(Number),
              Effect.catchTag("PlatformError", (error) => Effect.succeed(exitCodeOf(error))),
            )
          }),
        ).pipe(
          Effect.catchTag("PlatformError", (error) =>
            Effect.fail(
              new LaunchError({ command: file, message: `could not start ${file}: ${error.message}` }),
            ),
          ),
        )
      }

      const refresh = Effect.fnUntraced(function* (config: JugglerConfig, account: Account) {
        const reading = yield* usage.probe(account, config.commands)
        yield* store.appendSample(account.name, reading)
        yield* store.update((state) => withReading(state, account.name, reading, config.staleAfter * 1000))
      })

      const record = Effect.fnUntraced(function* (
        config: JugglerConfig,
        decision: Decision,
        request: LaunchRequest,
        startedAt: number,
        exitCode: number,
      ) {
        const endedAt = yield* Clock.currentTimeMillis
        yield* store.appendSession(
          new SessionRecord({
            at: startedAt,
            account: decision.account,
            client: request.client ?? NO_CLIENT,
            model: decision.model,
            seconds: Math.round((endedAt - startedAt) / 100) / 10,
            exitCode,
          }),
        )
        const account = config.accounts.find((candidate) => candidate.name === decision.account)
        if (exitCode !== 0 && account !== undefined) yield* refresh(config, account)
      })

      const run = Effect.fn("Launcher.run")(function* (request: LaunchRequest) {
        const named = providerOfCommand(yield* configStore.load, request.command)
        const flag = request.provider ?? null
        if (named !== null && flag !== null && flag !== named) {
          return yield* new LaunchError({
            command: request.command[0] ?? named,
            message: `${request.command[0]} is the ${named} CLI and cannot start on a ${flag} account; remove --provider ${flag}`,
          })
        }
        const routed = yield* routeRequest(request.client, request.model, flag ?? named)
        const switches = routed.provider === "claude" ? yield* providerVars : []
        if (Arr.isReadonlyArrayNonEmpty(switches)) {
          return yield* new LaunchError({
            command: request.command[0] ?? "claude",
            message: `${switches.join(", ")} sends the session to another provider, where no subscription applies; unset it to use juggler run`,
          })
        }
        if (hasModelFlag(request.command.slice(1))) {
          yield* Console.error(
            "juggler: routing does not see the command's --model; use juggler run --model <model> -- <command> instead",
          )
        }
        const { input, decision } = yield* route({ ...request, ...routed })
        if (decision.fellBack) yield* Console.error(`juggler: ${decision.why}`)
        const env = yield* environment(decision)
        const startedAt = yield* Clock.currentTimeMillis
        const exitCode = yield* spawnChild(commandOf(input.config, decision, request.command), env)
        yield* record(input.config, decision, request, startedAt, exitCode).pipe(
          Effect.catch((error) => Console.error(`juggler: could not record the session: ${error.message}`)),
        )
        return exitCode
      })

      return Launcher.of({ run })
    }),
  )
}
