import { createServer, type Server } from "node:http"
import { NodeServices } from "@effect/platform-node"
import { layer, vi } from "@effect/vitest"
import { Clock, Context, DateTime, Effect, FileSystem, Layer, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { DAY, HOUR } from "#domain/Format.ts"

export const ACCOUNTS_WITH_LOGIN = ["default", "work"] as const
export const REFUSED_TOKEN = "test-token-refused"

interface Result {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface RunOptions {
  readonly env?: Record<string, string>
  readonly stdin?: string
}

interface Request {
  readonly authorization: string | undefined
  readonly userAgent: string | undefined
}

// Decoding with the domain schemas checks that --json output round-trips; Struct ignores extra keys.
export const dataOf = <A, I>(schema: Schema.Codec<A, I>, result: Result): A =>
  Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ juggler: Schema.Literal(1), data: schema })),
  )(result.stdout).data

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis))
export const utcHour = (millis: number) => DateTime.toParts(DateTime.makeUnsafe(millis)).hour

const usageBody = (now: number) =>
  JSON.stringify({
    limits: [
      // Hours away from the 3 h boundary where status switches to minutes, so seconds of test run
      // time never change how a reset is shown.
      { kind: "session", percent: 41, resets_at: iso(now + 4 * HOUR), scope: null },
      { kind: "weekly_all", percent: 63.5, resets_at: iso(now + 2 * DAY), scope: null },
      {
        kind: "weekly_scoped",
        percent: 88,
        resets_at: iso(now + 2 * DAY),
        scope: { model: { display_name: "Opus" } },
      },
    ],
  })

export const credentials = (token: string, now: number) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: token,
      expiresAt: now + 5 * HOUR,
      refreshTokenExpiresAt: now + 20 * DAY,
      subscriptionType: "max",
    },
  })

const FAKE_CLAUDE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0 (Claude Code)"; exit 0; fi
echo "account=$JUGGLER_ACCOUNT"
echo "config=\${CLAUDE_CONFIG_DIR-unset}"
echo "model=\${ANTHROPIC_MODEL-unset}"
echo "apikey=\${ANTHROPIC_API_KEY-unset}"
echo "args=$*"
exit "\${FAKE_EXIT:-0}"
`

// Shadows /usr/bin/security on macOS, so no test reads the real Keychain; 44 is "item not found".
const FAKE_SECURITY = "#!/bin/sh\nexit 44\n"

const startStub = (body: string, requests: Array<Request>) =>
  Effect.acquireRelease(
    Effect.callback<Server>((resume) => {
      const server = createServer((request, response) => {
        requests.push({
          authorization: request.headers.authorization,
          userAgent: request.headers["user-agent"],
        })
        const refused = request.headers.authorization === `Bearer ${REFUSED_TOKEN}`
        response.writeHead(refused ? 401 : 200, { "content-type": "application/json" })
        response.end(refused ? "{}" : body)
      })
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void))
      }),
  )

export class Sandbox extends Context.Service<
  Sandbox,
  {
    readonly home: string
    readonly requests: ReadonlyArray<Request>
    readonly run: (args: ReadonlyArray<string>, options?: RunOptions) => Effect.Effect<Result>
  }
>()("test/Sandbox") {
  static readonly layer = Layer.effect(
    Sandbox,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const now = yield* Clock.currentTimeMillis
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-cli-" })
      const bin = yield* path.fromFileUrl(new URL(import.meta.resolve("#bin.ts")))

      for (const [dir, token] of [
        [".claude", "test-token-default"],
        [".claude-work", "test-token-work"],
      ] as const) {
        yield* fs.makeDirectory(path.join(home, dir), { recursive: true })
        yield* fs.writeFileString(path.join(home, dir, ".credentials.json"), credentials(token, now))
      }
      yield* fs.writeFileString(path.join(home, ".claude", "settings.json"), "{}\n")
      yield* fs.makeDirectory(path.join(home, ".claude", "skills"))
      yield* fs.makeDirectory(path.join(home, "bin"))
      for (const [name, script] of [
        ["claude", FAKE_CLAUDE],
        ["security", FAKE_SECURITY],
      ] as const) {
        yield* fs.writeFileString(path.join(home, "bin", name), script)
        yield* fs.chmod(path.join(home, "bin", name), 0o755)
      }

      const requests: Array<Request> = []
      const server = yield* startStub(usageBody(now), requests)
      const address = server.address()
      const port = address !== null && typeof address === "object" ? address.port : 0

      // extendEnv is off, so nothing from the real environment (a real CLAUDE_CONFIG_DIR or API key)
      // reaches juggler.
      const baseEnv = {
        HOME: home,
        PATH: `${path.join(home, "bin")}:${process.env.PATH ?? ""}`,
        TZ: "UTC",
        JUGGLER_CONFIG: path.join(home, "config", "config.toml"),
        JUGGLER_STATE_DIR: path.join(home, "state"),
        JUGGLER_USAGE_URL: `http://127.0.0.1:${port}/api/oauth/usage`,
      }

      const run = (args: ReadonlyArray<string>, options: RunOptions = {}) =>
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(process.execPath, [bin, ...args], {
                env: { ...baseEnv, ...options.env },
                extendEnv: false,
                stdin:
                  options.stdin === undefined
                    ? "ignore"
                    : Stream.make(new TextEncoder().encode(options.stdin)),
              }),
            )
            const [stdout, stderr, code] = yield* Effect.all(
              [
                Stream.mkString(Stream.decodeText(handle.stdout)),
                Stream.mkString(Stream.decodeText(handle.stderr)),
                handle.exitCode,
              ],
              { concurrency: "unbounded" },
            )
            return { code: Number(code), stdout, stderr }
          }),
        ).pipe(Effect.orDie)

      return Sandbox.of({ home, requests, run })
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer))
}

export const juggler = (args: ReadonlyArray<string>, options?: RunOptions) =>
  Sandbox.use((sandbox) => sandbox.run(args, options))

// Every test here starts juggler as real Node processes from source, which takes seconds each on a
// busy machine; the unit tests keep the 20 s default.
vi.setConfig({ testTimeout: 60_000 })

// One sandbox per test file: each test continues the setup the previous one left behind.
export const sandboxed = layer(Sandbox.layer, { excludeTestServices: true, timeout: "30 seconds" })
