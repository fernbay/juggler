import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Record,
  Schedule,
} from "effect"
import {
  type Account,
  type JugglerConfig,
  type Marker,
  type Reading,
  StateFile,
  type Usage,
  type UsageWindow,
} from "#domain/Domain.ts"
import type { ConfigError, DaemonRunning, StateError } from "#domain/Errors.ts"
import { DAY, HOUR, MINUTE, pct, stamp } from "#domain/Format.ts"
import { verdicts } from "#routing/Router.ts"
import { Alerts } from "#services/Alerts.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials, type OAuthToken, SIGN_IN_WARN_WITHIN } from "#services/Credentials.ts"
import { holdDaemonLock } from "#services/DaemonLock.ts"
import { Keepalive } from "#services/Keepalive.ts"
import { providers } from "#domain/Provider.ts"
import { Paths } from "#services/Paths.ts"
import { failsEverySession, StateStore, withReading } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

const MARKER_RECHECK_AFTER = 10 * MINUTE
const EARLY_CLEAR_RESET_OVER = 6 * HOUR
const EARLY_CLEAR_AFTER = 30 * MINUTE
const EARLY_CLEAR_BELOW_PCT = 90
const NEAR_FULL_EVERY = 12 * HOUR

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
    ? error.message
    : "unexpected error"
}

const isOpen = (
  config: JugglerConfig,
  state: StateFile,
  account: Account,
  reading: Usage,
  family: string | null,
) =>
  verdicts(
    {
      config,
      state: new StateFile({ ...state, readings: { ...state.readings, [account.name]: reading } }),
      markers: [],
      now: reading.at,
      withCredentials: new Set([account.name]),
    },
    family,
    account.provider,
  ).some((verdict) => verdict.account === account.name && verdict.open && !verdict.unknown)

// agy reports no account-wide week, only the family's own.
const weekOf = (reading: Usage, family: string | null): UsageWindow | undefined =>
  reading.weekly ?? (family === null ? undefined : reading.models[family])

const hasRoom = (reading: Usage, family: string | null) => {
  const window: UsageWindow | undefined = family === null ? undefined : reading.models[family]
  const week = weekOf(reading, family)
  return (
    week !== undefined &&
    week.pct < EARLY_CLEAR_BELOW_PCT &&
    (window === undefined || window.pct < EARLY_CLEAR_BELOW_PCT)
  )
}

const markerKey = (marker: Marker) => `${marker.account}.${marker.family ?? "_all"}`

export class Daemon extends Context.Service<
  Daemon,
  {
    readonly tick: Effect.Effect<void, ConfigError | StateError>
    readonly run: Effect.Effect<void, DaemonRunning | ConfigError | StateError>
  }
>()("juggler/Daemon") {
  static readonly layer = Layer.effect(
    Daemon,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { stateDir } = yield* Paths
      const configStore = yield* ConfigStore
      const store = yield* StateStore
      const credentials = yield* Credentials
      const usage = yield* UsageApi
      const alerts = yield* Alerts
      const keepalive = yield* Keepalive
      const lockPath = path.join(stateDir, "daemon.lock")

      // A stated reset far ahead may not match the reading. Clearing early at most once per stated
      // reset keeps a wrong reset from closing the account for days, and honours a repeated limit.
      const clearEarly = Effect.fnUntraced(function* (
        state: StateFile,
        marker: Marker,
        reading: Usage,
        family: string | null,
      ) {
        const statedReset = marker.statedReset ?? 0
        const key = `early.${markerKey(marker)}`
        if (
          statedReset - marker.setAt <= EARLY_CLEAR_RESET_OVER ||
          reading.at - marker.setAt < EARLY_CLEAR_AFTER ||
          !hasRoom(reading, family) ||
          state.alerted[key] === statedReset
        ) {
          return
        }
        let claimed = false
        yield* store.update((s) => {
          claimed = s.alerted[key] !== statedReset
          return claimed ? new StateFile({ ...s, alerted: Record.set(s.alerted, key, statedReset) }) : s
        })
        if (!claimed || !(yield* store.clearMarker(marker))) return
        yield* alerts.emit(
          "warn",
          marker.account,
          `${marker.family ?? "all models"} limit cleared before its stated reset ${stamp(statedReset)}: ` +
            `weekly at ${pct(weekOf(reading, family)?.pct ?? 0)}; another limit before then is honoured`,
        )
      })

      const clearMarkers = Effect.fnUntraced(function* (
        config: JugglerConfig,
        state: StateFile,
        account: Account,
        reading: Usage,
      ) {
        const markers = (yield* store.markers).filter((m) => m.account === account.name)
        for (const marker of markers) {
          if (marker.statedReset !== null && reading.at < marker.statedReset) {
            yield* clearEarly(
              state,
              marker,
              reading,
              marker.family ?? providers[account.provider].defaultFamily,
            )
          } else if (
            reading.at - marker.setAt >= MARKER_RECHECK_AFTER &&
            isOpen(config, state, account, reading, marker.family) &&
            (yield* store.clearMarker(marker))
          ) {
            yield* alerts.emit(
              "info",
              account.name,
              `${marker.family ?? "all models"} open again; limit cleared`,
            )
          }
        }
      })

      const nearFull = Effect.fnUntraced(function* (config: JugglerConfig, account: Account, reading: Usage) {
        const windows: ReadonlyArray<readonly [string, string, UsageWindow | null]> = [
          ["weekly", "weekly", reading.weekly],
          ...Object.entries(reading.models).map(([family, w]) => [family, `${family} weekly`, w] as const),
        ]
        for (const [slot, label, window] of windows) {
          if (window === null || window.pct < config.alerts.nearFullPct) continue
          const resets = window.resetsAt === null ? "" : `, resets ${stamp(window.resetsAt)}`
          yield* alerts.once(
            `full.${account.name}.${slot}`,
            NEAR_FULL_EVERY,
            "alert",
            account.name,
            `${label} at ${pct(window.pct)}${resets}`,
          )
        }
      })

      const signInExpiry = Effect.fnUntraced(function* (account: Account, token: OAuthToken) {
        const now = yield* Clock.currentTimeMillis
        if (token.refreshExpiresAt === null || token.refreshExpiresAt - now >= SIGN_IN_WARN_WITHIN) return
        const left = token.refreshExpiresAt - now
        const message =
          left > 0
            ? `sign-in expires in ${Math.round((left / DAY) * 10) / 10} days; run /login in Claude Code for this account`
            : "sign-in has expired; run /login in Claude Code for this account"
        yield* alerts.once(`login.${account.name}`, DAY, "alert", account.name, message)
      })

      const recordReading = Effect.fnUntraced(function* (
        config: JugglerConfig,
        account: Account,
        reading: Reading,
      ) {
        const name = account.name
        const staleMillis = config.staleAfter * 1000
        // Present while the account's probes keep failing, so only the first failure is reported.
        const failingKey = `failing.${name}`
        const failed = Predicate.isTagged(reading, "ProbeFailed")
        let firstFailure = false
        yield* store.update((state) => {
          firstFailure =
            failed && Predicate.isTagged(state.readings[name], "Usage") && !(failingKey in state.alerted)
          return new StateFile({
            ...withReading(state, name, reading, staleMillis),
            alerted: failed
              ? Record.set(state.alerted, failingKey, state.alerted[failingKey] ?? reading.at)
              : Record.remove(state.alerted, failingKey),
          })
        })
        if (firstFailure && failed) {
          yield* alerts.emit(
            "warn",
            name,
            failsEverySession(reading)
              ? `usage probe failed (${reading.reason}: ${reading.detail}); no new sessions until a probe succeeds`
              : `usage probe failed (${reading.reason}); keeping the last reading for up to ${config.staleAfter} s`,
          )
        }
      })

      const tickAccount = Effect.fnUntraced(function* (
        config: JugglerConfig,
        state: StateFile,
        account: Account,
      ) {
        const token = yield* Effect.option(credentials.read(account))
        const reading = yield* usage.probe(account, config.commands)
        yield* store.appendSample(account.name, reading)
        yield* recordReading(config, account, reading)
        if (Option.isSome(token)) {
          if (config.keepalive.enabled) {
            yield* keepalive.maintain({
              config,
              account,
              token: token.value,
              attempt: state.keepalive[account.name],
              lastReading: reading,
            })
          }
          yield* signInExpiry(account, token.value)
        }
        if (Predicate.isTagged(reading, "Usage")) {
          yield* clearMarkers(config, state, account, reading)
          yield* nearFull(config, account, reading)
        }
      })

      const tick = Effect.gen(function* () {
        const config = yield* configStore.load
        const state = yield* store.read
        const accounts = yield* Effect.filter(
          config.accounts.filter((account) => account.enabled),
          (account) => credentials.exists(account),
        )
        yield* Effect.forEach(accounts, (account) => tickAccount(config, state, account), {
          discard: true,
        })
        const now = yield* Clock.currentTimeMillis
        yield* store.update((s) => new StateFile({ ...s, tickedAt: now }))
      }).pipe(Effect.withSpan("Daemon.tick"))

      const survive = <E>(effect: Effect.Effect<void, E>) =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.ignore(alerts.emit("warn", null, `tick failed: ${describe(cause)}`)),
          ),
        )

      const run = Effect.scoped(
        Effect.gen(function* () {
          const config = yield* configStore.load
          yield* holdDaemonLock(lockPath).pipe(Effect.provideService(FileSystem.FileSystem, fs))
          yield* alerts.emit("info", null, "daemon started")
          yield* survive(tick).pipe(Effect.repeat(Schedule.spaced(Duration.seconds(config.interval))))
        }),
      ).pipe(Effect.withSpan("Daemon.run"))

      return Daemon.of({ tick, run })
    }),
  )
}
