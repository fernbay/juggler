import {
  Clock,
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Predicate,
  type Redacted,
  Schema,
} from "effect"
import { HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http"
import { ChildProcessSpawner } from "effect/process"
import pkg from "#package.json" with { type: "json" }
import {
  type Account,
  type Commands,
  ProbeFailed,
  type ProbeFailureReason,
  type Reading,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { ConfigError } from "#domain/Errors.ts"
import { familyOf } from "#domain/Model.ts"
import { probeAgy, probeCodex } from "#services/CliUsage.ts"
import { Credentials, type OAuthToken, refreshable } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"

export const DEFAULT_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
export const USER_AGENT = `juggler/${pkg.version}`
const TIMEOUT = Duration.seconds(20)

const ResetsAt = Schema.optional(Schema.NullOr(Schema.DateTimeUtcFromString))

const Limit = Schema.Struct({
  kind: Schema.String,
  percent: Schema.optional(Schema.NullOr(Schema.Number)),
  resets_at: ResetsAt,
  scope: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        model: Schema.optional(
          Schema.NullOr(Schema.Struct({ display_name: Schema.optional(Schema.NullOr(Schema.String)) })),
        ),
      }),
    ),
  ),
})
type Limit = typeof Limit.Type

const LegacyWindow = Schema.NullOr(
  Schema.Struct({
    utilization: Schema.optional(Schema.NullOr(Schema.Number)),
    resets_at: ResetsAt,
    locked_reason: Schema.optional(Schema.Unknown),
  }),
)
type LegacyWindow = typeof LegacyWindow.Type

const UsageBody = Schema.Struct({
  limits: Schema.optional(Schema.NullOr(Schema.Array(Limit))),
  five_hour: Schema.optional(LegacyWindow),
  seven_day: Schema.optional(LegacyWindow),
  seven_day_opus: Schema.optional(LegacyWindow),
  seven_day_sonnet: Schema.optional(LegacyWindow),
})
type UsageBody = typeof UsageBody.Type

const usageWindow = (pct: number | null | undefined, resetsAt: DateTime.Utc | null | undefined) =>
  new UsageWindow({ pct: pct ?? 0, resetsAt: resetsAt ? DateTime.toEpochMillis(resetsAt) : null })

const fromLimit = (limit: Limit | undefined) => (limit ? usageWindow(limit.percent, limit.resets_at) : null)
const fromLegacy = (window: LegacyWindow | undefined) =>
  window ? usageWindow(window.utilization, window.resets_at) : null

const toUsage = (body: UsageBody, at: number): Usage => {
  const limits = body.limits ?? []
  const byKind = (kind: string) => limits.findLast((limit) => limit.kind === kind)

  const models: Record<string, UsageWindow> = {}
  for (const [family, window] of [
    ["opus", body.seven_day_opus],
    ["sonnet", body.seven_day_sonnet],
  ] as const) {
    const legacy = fromLegacy(window)
    if (legacy) models[family] = legacy
  }
  for (const limit of limits) {
    const family = limit.kind === "weekly_scoped" ? familyOf(limit.scope?.model?.display_name ?? "") : null
    if (family) models[family] = usageWindow(limit.percent, limit.resets_at)
  }

  const legacyWindows = [body.five_hour, body.seven_day, body.seven_day_opus, body.seven_day_sonnet]
  return new Usage({
    at,
    session: fromLimit(byKind("session")) ?? fromLegacy(body.five_hour),
    weekly: fromLimit(byKind("weekly_all")) ?? fromLegacy(body.seven_day),
    models,
    locked: legacyWindows.some((window) => Predicate.isNotNullish(window?.locked_reason)),
  })
}

const failed = (at: number, reason: ProbeFailureReason, detail: string) =>
  new ProbeFailed({ at, reason, detail })

const signInExpired = (token: OAuthToken, at: number) =>
  token.refreshExpiresAt !== null &&
  token.refreshExpiresAt <= at &&
  (token.expiresAt === null || token.expiresAt <= at)

// Only a refusal of a token that the next session can refresh leaves the login alive.
const checkStatus = (response: HttpClientResponse.HttpClientResponse, token: OAuthToken, at: number) => {
  if (response.status >= 200 && response.status < 300) return Effect.succeed(response)
  if (response.status !== 401 && response.status !== 403) {
    return Effect.fail(failed(at, "http_error", `http ${response.status}`))
  }
  const reason = refreshable(token, at) ? "unauthorized" : "signed_out"
  return Effect.fail(failed(at, reason, `http ${response.status}`))
}

const isLoopback = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname)

// The override exists for tests and local proxies; anything else would send a bearer token in clear text.
export const acceptUsageUrl = (raw: string): URL | null => {
  const url = URL.parse(raw)
  if (url === null) return null
  if (url.protocol === "https:") return url
  return url.protocol === "http:" && isLoopback(url.hostname) ? url : null
}

const usageUrl = Config.String("JUGGLER_USAGE_URL").pipe(
  Config.withDefault(DEFAULT_USAGE_URL),
  Effect.mapError(
    () => new ConfigError({ path: "JUGGLER_USAGE_URL", message: "could not read JUGGLER_USAGE_URL" }),
  ),
  Effect.flatMap((raw) => {
    const url = acceptUsageUrl(raw)
    return url
      ? Effect.succeed(url)
      : Effect.fail(
          new ConfigError({
            path: "JUGGLER_USAGE_URL",
            message: "JUGGLER_USAGE_URL must be an https: URL or a loopback http: URL",
          }),
        )
  }),
)

export class UsageApi extends Context.Service<
  UsageApi,
  {
    readonly probe: (account: Account, commands: Commands) => Effect.Effect<Reading>
  }
>()("juggler/UsageApi") {
  static readonly layer = Layer.effect(
    UsageApi,
    Effect.gen(function* () {
      const url = yield* usageUrl
      const client = yield* HttpClient.HttpClient
      const credentials = yield* Credentials
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const { home } = yield* Paths

      const request = (token: Redacted.Redacted) =>
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.bearerToken(token),
          HttpClientRequest.setHeaders({ "anthropic-beta": "oauth-2025-04-20", "user-agent": USER_AGENT }),
          HttpClientRequest.acceptJson,
        )

      // Error details are fixed strings: HTTP and schema errors carry the request and the body.
      // Trace propagation is off so that no b3 or traceparent header goes out with the token.
      const fetchUsage = (token: OAuthToken, at: number) =>
        client.execute(request(token.accessToken)).pipe(
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.flatMap((response) => checkStatus(response, token, at)),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(Schema.decodeUnknownEffect(UsageBody)),
          Effect.map((body) => toUsage(body, at)),
          Effect.timeout(TIMEOUT),
          Effect.catchTags({
            HttpClientError: (error) =>
              Effect.fail(
                Predicate.isTagged(error.reason, "TransportError")
                  ? failed(at, "network", "request failed")
                  : failed(at, "bad_response", "unreadable response body"),
              ),
            SchemaError: () => Effect.fail(failed(at, "bad_response", "unexpected response shape")),
            TimeoutError: () => Effect.fail(failed(at, "network", "no response within 20 s")),
          }),
        )

      const probe = Effect.fn("UsageApi.probe")(function* (account: Account, commands: Commands) {
        const at = yield* Clock.currentTimeMillis
        if (account.provider !== "claude") {
          const cli = account.provider === "codex" ? probeCodex : probeAgy
          return yield* cli(account, commands[account.provider], home, at).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
        }
        return yield* credentials.read(account).pipe(
          Effect.mapError((error) => failed(at, "no_credentials", error.message)),
          Effect.flatMap((token) =>
            signInExpired(token, at)
              ? Effect.fail(failed(at, "signed_out", "sign-in expired"))
              : fetchUsage(token, at),
          ),
          Effect.catch((failure) => Effect.succeed(failure)),
        )
      })

      return UsageApi.of({ probe })
    }),
  )
}
