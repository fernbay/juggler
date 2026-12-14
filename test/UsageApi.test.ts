import { readFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import { NodeHttpClient, NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, DateTime, Effect, Exit, Fiber, Layer, Redacted } from "effect"
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import {
  Account,
  Ceilings,
  defaultCommands,
  ProbeFailed,
  type Reading,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { CredentialsError } from "#domain/Errors.ts"
import { Credentials, type OAuthToken } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"
import { acceptUsageUrl, DEFAULT_USAGE_URL, UsageApi, USER_AGENT } from "#services/UsageApi.ts"
import { assertNoToken, TOKEN } from "#test/support/Checks.ts"

const work = new Account({
  name: "work",
  dir: "/nonexistent/.claude-work",
  weight: 1,
  enabled: true,
  ceilings: Ceilings.defaults,
})

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")
const expected = (pct: number, iso: string) =>
  new UsageWindow({ pct, resetsAt: DateTime.toEpochMillis(DateTime.makeUnsafe(iso)) })

const token: OAuthToken = {
  accessToken: Redacted.make(TOKEN),
  expiresAt: null,
  refreshExpiresAt: null,
  subscription: "max",
}

const credentialsLayer = (result: Effect.Effect<OAuthToken, CredentialsError> = Effect.succeed(token)) =>
  Layer.succeed(Credentials, Credentials.of({ read: () => result, exists: () => Effect.succeed(true) }))

type Respond = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<Response, HttpClientError.HttpClientError>

const json =
  (body: string, status = 200) =>
  () =>
    Effect.succeed(new Response(body, { status, headers: { "content-type": "application/json" } }))

const harness = (
  respond: Respond,
  options: { env?: Record<string, string>; credentials?: Layer.Layer<Credentials> } = {},
) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = []
  const client = HttpClient.make((request) => {
    requests.push(request)
    return Effect.map(respond(request), (response) => HttpClientResponse.fromWeb(request, response))
  })
  const layer = UsageApi.layer.pipe(
    Layer.provide([
      Layer.succeed(HttpClient.HttpClient, client),
      options.credentials ?? credentialsLayer(),
      paths,
      ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.env ?? {})),
      NodeServices.layer,
    ]),
  )
  return { requests, layer }
}

const paths = Layer.succeed(
  Paths,
  Paths.of({ home: "/home/someone", configFile: "", stateDir: "", claudeHome: "/home/someone/.claude" }),
)

const probeWith = (respond: Respond, options?: Parameters<typeof harness>[1]) => {
  const { requests, layer } = harness(respond, options)
  return Effect.service(UsageApi).pipe(
    Effect.flatMap((api) => api.probe(work, defaultCommands)),
    Effect.provide(layer),
    Effect.map((reading) => ({ reading, requests })),
  )
}

const assertFailed = (reading: Reading, reason: string, detail?: string) => {
  assertNoToken(reading)
  assert.instanceOf(reading, ProbeFailed)
  assert.strictEqual(reading.reason, reason)
  if (detail !== undefined) assert.strictEqual(reading.detail, detail)
}

const usageOf = (reading: Reading) => {
  assertNoToken(reading)
  assert.instanceOf(reading, Usage)
  return reading
}

type Handler = (headers: IncomingHttpHeaders) => { readonly status: number; readonly location?: string }

// A real loopback server, for what only the production HTTP client decides, such as redirects.
const listen = (handle: Handler) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const server = createServer((request, response) => {
        const { status, location } = handle(request.headers)
        response.writeHead(status, location === undefined ? {} : { location })
        response.end("{}")
      })
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections()
        server.close(() => resume(Effect.void))
      }),
  ).pipe(
    Effect.map((server) => {
      const address = server.address()
      return `http://127.0.0.1:${address !== null && typeof address === "object" ? address.port : 0}`
    }),
  )

describe("UsageApi", () => {
  it.effect("sends the token only in the Authorization header, with honest headers", () =>
    Effect.gen(function* () {
      const { requests } = yield* probeWith(json(fixture("usage-empty.json")))
      const [request] = requests
      assert.strictEqual(requests.length, 1)
      assert.strictEqual(request?.url, DEFAULT_USAGE_URL)
      assert.strictEqual(request?.method, "GET")
      assert.strictEqual(request?.headers["authorization"], `Bearer ${TOKEN}`)
      assert.strictEqual(request?.headers["anthropic-beta"], "oauth-2025-04-20")
      assert.strictEqual(request?.headers["user-agent"], USER_AGENT)
      assert.deepStrictEqual(Object.keys(request?.headers ?? {}).toSorted(), [
        "accept",
        "anthropic-beta",
        "authorization",
        "user-agent",
      ])
      assert.match(USER_AGENT, /^juggler\/\d+\.\d+\.\d+/)
    }),
  )

  it.effect("reads the limits[] shape, ignoring unknown kinds and the legacy duplicate", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000)
      const { reading } = yield* probeWith(json(fixture("usage-limits.json")))
      const usage = usageOf(reading)
      assert.strictEqual(usage.at, 1_000)
      assert.deepStrictEqual(usage.session, expected(41, "2026-03-02T15:00:00.482Z"))
      assert.deepStrictEqual(usage.weekly, expected(63.5, "2026-03-06T09:00:00.482Z"))
      assert.deepStrictEqual(Object.keys(usage.models), ["opus"])
      assert.strictEqual(usage.models["opus"]?.pct, 88)
      assert.isFalse(usage.locked)
    }),
  )

  it.effect("reads the legacy shape, with model windows and locked_reason", () =>
    Effect.gen(function* () {
      const { reading } = yield* probeWith(json(fixture("usage-legacy.json")))
      const usage = usageOf(reading)
      assert.deepStrictEqual(usage.session, expected(97, "2026-03-02T15:00:00Z"))
      assert.deepStrictEqual(usage.weekly, expected(54, "2026-03-06T09:00:00Z"))
      assert.deepStrictEqual(Object.keys(usage.models), ["opus"])
      assert.strictEqual(usage.models["opus"]?.pct, 100)
      assert.isTrue(usage.locked)
    }),
  )

  it.effect("fills only the slots limits[] lacks from the legacy fields", () =>
    Effect.gen(function* () {
      const body = JSON.stringify({
        limits: [{ kind: "session", percent: 10, resets_at: null, scope: null }],
        five_hour: { utilization: 99, resets_at: null },
        seven_day: { utilization: 30, resets_at: null },
        seven_day_sonnet: { utilization: 20, resets_at: null },
      })
      const usage = usageOf((yield* probeWith(json(body))).reading)
      assert.strictEqual(usage.session?.pct, 10)
      assert.strictEqual(usage.weekly?.pct, 30)
      assert.strictEqual(usage.models["sonnet"]?.pct, 20)
    }),
  )

  it.effect("reads an empty response as a reading with no windows", () =>
    Effect.gen(function* () {
      const usage = usageOf((yield* probeWith(json(fixture("usage-empty.json")))).reading)
      assert.isNull(usage.session)
      assert.isNull(usage.weekly)
      assert.deepStrictEqual(usage.models, {})
      assert.isFalse(usage.locked)
    }),
  )

  it.effect.each([
    { name: "the malformed fixture", body: fixture("usage-malformed.json") },
    { name: "a non-JSON body", body: "<html>upstream error</html>" },
    { name: "an empty body", body: "" },
    { name: "a JSON array", body: "[]" },
  ])("maps $name to bad_response", ({ body }) =>
    Effect.gen(function* () {
      assertFailed((yield* probeWith(json(body))).reading, "bad_response")
    }),
  )

  // The test clock starts at 0, so a negative time is in the past.
  const lapsed = { ...token, expiresAt: -60_000, refreshExpiresAt: 86_400_000 }
  it.effect.each([
    { status: 401, login: "a live token", stored: token, reason: "signed_out" },
    { status: 403, login: "a live token", stored: token, reason: "signed_out" },
    { status: 401, login: "a lapsed token with a valid sign-in", stored: lapsed, reason: "unauthorized" },
    { status: 403, login: "a lapsed token with a valid sign-in", stored: lapsed, reason: "unauthorized" },
    { status: 429, login: "a live token", stored: token, reason: "http_error" },
    { status: 500, login: "a live token", stored: token, reason: "http_error" },
  ])("maps HTTP $status for $login to $reason", ({ status, stored, reason }) =>
    Effect.gen(function* () {
      const body = JSON.stringify({ error: { type: "error", message: `echo ${TOKEN}` } })
      const { reading } = yield* probeWith(json(body, status), {
        credentials: credentialsLayer(Effect.succeed(stored)),
      })
      assertFailed(reading, reason, `http ${status}`)
    }),
  )

  it.effect("maps an expired sign-in to signed_out without calling the endpoint", () =>
    Effect.gen(function* () {
      const expired = { ...token, expiresAt: -60_000, refreshExpiresAt: -1 }
      const { reading, requests } = yield* probeWith(json("{}"), {
        credentials: credentialsLayer(Effect.succeed(expired)),
      })
      assertFailed(reading, "signed_out", "sign-in expired")
      assert.strictEqual(requests.length, 0)
    }),
  )

  it.effect("maps a transport failure to network", () =>
    Effect.gen(function* () {
      const { reading } = yield* probeWith((request) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({ request, cause: new Error("ECONNREFUSED") }),
          }),
        ),
      )
      assertFailed(reading, "network")
    }),
  )

  it.effect("gives up after 20 seconds", () =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(probeWith(() => Effect.never))
      yield* TestClock.adjust("19 seconds")
      assert.isUndefined(fiber.pollUnsafe())
      yield* TestClock.adjust("1 second")
      const { reading } = yield* Fiber.join(fiber)
      assertFailed(reading, "network")
    }),
  )

  it.effect("maps a credentials failure to no_credentials without calling the endpoint", () =>
    Effect.gen(function* () {
      const missing = new CredentialsError({ account: "work", reason: "missing", message: "no login" })
      const { reading, requests } = yield* probeWith(json("{}"), {
        credentials: credentialsLayer(Effect.fail(missing)),
      })
      assertFailed(reading, "no_credentials", "no login")
      assert.strictEqual(requests.length, 0)
    }),
  )

  it.effect("sends requests to an accepted JUGGLER_USAGE_URL", () =>
    Effect.gen(function* () {
      const env = { JUGGLER_USAGE_URL: "http://127.0.0.1:8123/usage" }
      const { requests } = yield* probeWith(json("{}"), { env })
      assert.strictEqual(requests[0]?.url, "http://127.0.0.1:8123/usage")
    }),
  )

  it.effect("does not follow a redirect, so the token never reaches another address", () =>
    Effect.gen(function* () {
      const reached: Array<IncomingHttpHeaders> = []
      const elsewhere = yield* listen((headers) => {
        reached.push(headers)
        return { status: 200 }
      })
      const usageUrl = yield* listen(() => ({ status: 302, location: `${elsewhere}/usage` }))
      const reading = yield* Effect.service(UsageApi).pipe(
        Effect.flatMap((api) => api.probe(work, defaultCommands)),
        Effect.provide(
          UsageApi.layer.pipe(
            Layer.provide([
              NodeHttpClient.layerNodeHttp,
              credentialsLayer(),
              paths,
              ConfigProvider.layer(ConfigProvider.fromEnvRecord({ JUGGLER_USAGE_URL: `${usageUrl}/usage` })),
              NodeServices.layer,
            ]),
          ),
        ),
      )
      assertFailed(reading, "http_error", "http 302")
      assert.deepStrictEqual(reached, [])
    }).pipe(Effect.scoped),
  )

  it.effect("refuses to build with a JUGGLER_USAGE_URL that would send the token in clear text", () =>
    Effect.gen(function* () {
      const { layer, requests } = harness(json("{}"), {
        env: { JUGGLER_USAGE_URL: "http://usage.example.com/usage" },
      })
      const exit = yield* Effect.exit(Effect.provide(Effect.service(UsageApi), layer))
      assert.isTrue(Exit.isFailure(exit))
      assert.strictEqual(requests.length, 0)
    }),
  )

  it.each([
    ["https://usage.example.com/api", true],
    ["http://localhost:8080/usage", true],
    ["http://127.0.0.1/usage", true],
    ["http://[::1]:9000/usage", true],
    ["http://example.com/usage", false],
    ["http://127.0.0.1.example.com/usage", false],
    ["http://localhost.example.com/usage", false],
    ["ftp://localhost/usage", false],
    ["not a url", false],
  ] as const)("acceptUsageUrl(%s) is %s", (raw, accepted) => {
    assert.strictEqual(acceptUsageUrl(raw) !== null, accepted)
  })
})
