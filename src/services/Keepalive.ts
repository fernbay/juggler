import { Clock, Context, Effect, FileSystem, Layer, Path, Predicate, Record } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  type Account,
  type JugglerConfig,
  KeepaliveAttempt,
  type Reading,
  StateFile,
} from "#domain/Domain.ts"
import type { StateError } from "#domain/Errors.ts"
import { MINUTE } from "#domain/Format.ts"
import { Alerts } from "#services/Alerts.ts"
import type { OAuthToken } from "#services/Credentials.ts"
import { accountEnv, withoutProviders } from "#services/AccountEnv.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"

const EXPIRES_SOON = 10 * MINUTE
const RETRY_AFTER = 10 * MINUTE
const REFRESHED_BY = 10 * MINUTE
const CHECK_AFTER = 5 * MINUTE
const STILL_LOW = 15 * MINUTE

export interface KeepaliveInput {
  readonly config: JugglerConfig
  readonly account: Account
  readonly token: OAuthToken
  readonly attempt: KeepaliveAttempt | undefined
  readonly lastReading: Reading
}

const minutes = (millis: number) => `${Math.round(millis / MINUTE)} min`
const hours = (millis: number) => `${Math.round(millis / (6 * MINUTE)) / 10} h`

const isUnauthorized = (reading: Reading) =>
  Predicate.isTagged(reading, "ProbeFailed") && reading.reason === "unauthorized"

const withAttempt = (name: string, attempt: KeepaliveAttempt | null) => (state: StateFile) =>
  new StateFile({
    ...state,
    keepalive:
      attempt === null ? Record.remove(state.keepalive, name) : Record.set(state.keepalive, name, attempt),
  })

export class Keepalive extends Context.Service<
  Keepalive,
  {
    readonly maintain: (input: KeepaliveInput) => Effect.Effect<void, StateError>
  }
>()("juggler/Keepalive") {
  static readonly layer = Layer.effect(
    Keepalive,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { stateDir, home } = yield* Paths
      const store = yield* StateStore
      const alerts = yield* Alerts
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // Claude Code treats its working directory as a project, so sessions get a private one. It is not
      // tied to this layer's scope: a session started by a one-shot `juggler tick` outlives the process.
      const workDir = path.join(stateDir, "keepalive")

      const startSession = (config: JugglerConfig, account: Account) =>
        Effect.scoped(
          Effect.gen(function* () {
            yield* fs.makeDirectory(workDir, { recursive: true, mode: 0o700 })
            const handle = yield* spawner.spawn(
              ChildProcess.make(
                config.keepalive.claude,
                ["-p", "--model", config.keepalive.model, "Reply OK."],
                {
                  cwd: workDir,
                  env: { ...accountEnv(account, home), ...withoutProviders },
                  extendEnv: true,
                  stdin: "ignore",
                  stdout: "ignore",
                  stderr: "ignore",
                  detached: true,
                },
              ),
            )
            yield* handle.unref
          }),
        )

      const followUp = Effect.fnUntraced(function* (
        account: Account,
        attempt: KeepaliveAttempt,
        expiresAt: number,
        now: number,
      ) {
        if (expiresAt > (attempt.expiresAtBefore ?? attempt.at) + REFRESHED_BY) {
          let cleared = false
          yield* store.update((state) => {
            cleared = state.keepalive[account.name]?.at === attempt.at
            return cleared ? withAttempt(account.name, null)(state) : state
          })
          if (cleared) {
            yield* alerts.emit("info", account.name, `token refreshed, ${hours(expiresAt - now)} left`)
          }
          return true
        }
        if (now - attempt.at >= CHECK_AFTER && expiresAt - now < STILL_LOW) {
          yield* alerts.once(
            `keepalive.${account.name}`,
            RETRY_AFTER,
            "warn",
            account.name,
            `token not refreshed ${minutes(now - attempt.at)} after a keepalive session`,
          )
        }
        return false
      })

      const maintain = Effect.fn("Keepalive.maintain")(function* (input: KeepaliveInput) {
        const { config, account, attempt } = input
        const { expiresAt } = input.token
        const now = yield* Clock.currentTimeMillis
        if (
          attempt !== undefined &&
          expiresAt !== null &&
          (yield* followUp(account, attempt, expiresAt, now))
        ) {
          return
        }

        const left = expiresAt === null ? null : expiresAt - now
        const expiring = left !== null && left < EXPIRES_SOON
        if (!expiring && !isUnauthorized(input.lastReading)) return
        if (attempt !== undefined && now - attempt.at < RETRY_AFTER) return

        // A daemon tick and a scheduled `juggler tick` can run at once; only the one that records the
        // attempt under the state lock starts a session.
        let claimed = false
        yield* store.update((state) => {
          const last = state.keepalive[account.name]
          claimed = last === undefined || now - last.at >= RETRY_AFTER
          if (!claimed) return state
          return withAttempt(
            account.name,
            new KeepaliveAttempt({ at: now, expiresAtBefore: expiresAt }),
          )(state)
        })
        if (!claimed) return
        const why = expiring ? `token expires in ${minutes(Math.max(left, 0))}` : "usage probe was refused"
        yield* startSession(config, account).pipe(
          Effect.andThen(
            alerts.emit("info", account.name, `${why}; started a keepalive session to refresh it`),
          ),
          Effect.catchTag("PlatformError", () =>
            alerts.emit(
              "warn",
              account.name,
              `${why}; could not start ${config.keepalive.claude} for keepalive`,
            ),
          ),
        )
      })

      return Keepalive.of({ maintain })
    }),
  )
}
