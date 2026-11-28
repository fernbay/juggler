import { NodeFileSystem, NodePath } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import { ConfigProvider, Effect, Fiber, FileSystem, Layer, Path, Redacted, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { Account, Ceilings, DEFAULT_DIR } from "#domain/Domain.ts"
import { CredentialsError } from "#domain/Errors.ts"
import { Credentials } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"
import { assertNoToken, TOKEN, unused } from "#test/support/Checks.ts"

const account = (name: string, dir: string) =>
  new Account({ name, dir, weight: 1, enabled: true, ceilings: Ceilings.defaults })

const credentialsJson = (oauth: Record<string, unknown>) => JSON.stringify({ claudeAiOauth: oauth })

const validOauth = {
  accessToken: TOKEN,
  refreshToken: "sk-ant-ort01-refresh-do-not-leak",
  expiresAt: 1_772_000_000_000,
  refreshTokenExpiresAt: 1_774_000_000_000,
  scopes: ["user:inference", "user:profile"],
  subscriptionType: "max",
}

interface Keychain {
  readonly output: string
  readonly exitCode: number
  readonly calls: Array<ReadonlyArray<string>>
  readonly hangs?: boolean
}

const argsOf = (command: ChildProcess.Command) =>
  ChildProcess.isStandardCommand(command) ? [command.command, ...command.args.map(String)] : []

const stubSpawner = (keychain: Keychain) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.ChildProcessSpawner.of({
      spawn: unused,
      exitCode: (command) =>
        Effect.sync(() => keychain.calls.push(argsOf(command))).pipe(
          Effect.andThen(keychain.hangs === true ? Effect.never : Effect.succeed(keychain.exitCode)),
          Effect.map(ChildProcessSpawner.ExitCode),
        ),
      string: (command) =>
        Effect.sync(() => keychain.calls.push(argsOf(command))).pipe(
          Effect.andThen(keychain.hangs === true ? Effect.never : Effect.succeed(keychain.output)),
        ),
      lines: unused,
      streamString: () => Stream.die("unexpected child process"),
      streamLines: () => Stream.die("unexpected child process"),
    }),
  )

const noKeychain = (): Keychain => ({ output: "", exitCode: 44, calls: [] })

const setup = Effect.fn(function* (
  platform: NodeJS.Platform,
  keychain: Keychain = noKeychain(),
  env: Record<string, string> = { USER: "tester" },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-credentials-" })
  const claudeHome = path.join(home, ".claude")
  const customDir = path.join(home, ".claude-work")
  yield* fs.makeDirectory(claudeHome)
  yield* fs.makeDirectory(customDir)
  const paths = Layer.succeed(
    Paths,
    Paths.of({
      home,
      configFile: path.join(home, ".config", "juggler", "config.toml"),
      stateDir: path.join(home, ".local", "state", "juggler"),
      claudeHome,
    }),
  )
  const credentials = yield* Effect.service(Credentials).pipe(
    Effect.provide(
      Credentials.layerFor(platform).pipe(
        Layer.provide([
          NodeFileSystem.layer,
          NodePath.layer,
          paths,
          stubSpawner(keychain),
          ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
        ]),
      ),
    ),
  )
  return { fs, path, claudeHome, customDir, credentials, keychain }
})

const nodeLayers = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

describe("Credentials", () => {
  it.effect("reads the default account from the Claude home and redacts the token", () =>
    Effect.gen(function* () {
      const { fs, path, claudeHome, credentials } = yield* setup("linux")
      yield* fs.writeFileString(path.join(claudeHome, ".credentials.json"), credentialsJson(validOauth))

      const token = yield* credentials.read(account("default", DEFAULT_DIR))
      assert.strictEqual(Redacted.value(token.accessToken), TOKEN)
      assert.strictEqual(token.expiresAt, 1_772_000_000_000)
      assert.strictEqual(token.refreshExpiresAt, 1_774_000_000_000)
      assert.strictEqual(token.subscription, "max")
      assertNoToken(token)
      assert.isTrue(yield* credentials.exists(account("default", DEFAULT_DIR)))
    }).pipe(Effect.provide(nodeLayers)),
  )

  it.effect("reads a custom directory and defaults absent optional fields to null", () =>
    Effect.gen(function* () {
      const { fs, path, customDir, credentials } = yield* setup("linux")
      yield* fs.writeFileString(
        path.join(customDir, ".credentials.json"),
        credentialsJson({ accessToken: TOKEN }),
      )

      const token = yield* credentials.read(account("work", customDir))
      assert.strictEqual(Redacted.value(token.accessToken), TOKEN)
      assert.isNull(token.expiresAt)
      assert.isNull(token.refreshExpiresAt)
      assert.isNull(token.subscription)
    }).pipe(Effect.provide(nodeLayers)),
  )

  it.effect("reports a missing or empty file as missing", () =>
    Effect.gen(function* () {
      const { fs, path, customDir, credentials } = yield* setup("linux")
      const work = account("work", customDir)

      const absent = yield* Effect.flip(credentials.read(work))
      assert.strictEqual(absent.reason, "missing")
      assert.isFalse(yield* credentials.exists(work))

      yield* fs.writeFileString(path.join(customDir, ".credentials.json"), "")
      const empty = yield* Effect.flip(credentials.read(work))
      assert.strictEqual(empty.reason, "missing")
      assert.isFalse(yield* credentials.exists(work))
    }).pipe(Effect.provide(nodeLayers)),
  )

  it.effect.each([
    { name: "truncated JSON", content: `{"claudeAiOauth":{"accessToken":"${TOKEN}"` },
    { name: "a wrong field type", content: credentialsJson({ ...validOauth, expiresAt: "tomorrow" }) },
    {
      name: "a token that is not a string",
      content: JSON.stringify({ claudeAiOauth: { accessToken: [TOKEN] } }),
    },
    { name: "no oauth section", content: JSON.stringify({ apiKey: TOKEN }) },
  ])("reports $name as malformed without quoting the file", ({ content }) =>
    Effect.gen(function* () {
      const { fs, path, customDir, credentials } = yield* setup("linux")
      yield* fs.writeFileString(path.join(customDir, ".credentials.json"), content)

      const error = yield* Effect.flip(credentials.read(account("work", customDir)))
      assert.instanceOf(error, CredentialsError)
      assert.strictEqual(error.reason, "malformed")
      assertNoToken(error)
      assert.notInclude(error.message, TOKEN)
    }).pipe(Effect.provide(nodeLayers)),
  )

  it.effect("reports a file that cannot be read as unreadable", () =>
    Effect.gen(function* () {
      const { fs, path, customDir, credentials } = yield* setup("linux")
      yield* fs.makeDirectory(path.join(customDir, ".credentials.json"))

      const error = yield* Effect.flip(credentials.read(account("work", customDir)))
      assert.strictEqual(error.reason, "unreadable")
      assert.isFalse(yield* credentials.exists(account("work", customDir)))
    }).pipe(Effect.provide(nodeLayers)),
  )

  it.effect("never consults the Keychain outside macOS", () =>
    Effect.gen(function* () {
      const keychain: Keychain = { output: credentialsJson(validOauth), exitCode: 0, calls: [] }
      const { credentials } = yield* setup("linux", keychain)

      const error = yield* Effect.flip(credentials.read(account("default", DEFAULT_DIR)))
      assert.strictEqual(error.reason, "missing")
      assert.isFalse(yield* credentials.exists(account("default", DEFAULT_DIR)))
      assert.deepStrictEqual(keychain.calls, [])
    }).pipe(Effect.provide(nodeLayers)),
  )

  describe("on macOS", () => {
    it.effect("reads the default account from the Keychain when the file is absent", () =>
      Effect.gen(function* () {
        const keychain: Keychain = { output: `${credentialsJson(validOauth)}\n`, exitCode: 0, calls: [] }
        const { credentials } = yield* setup("darwin", keychain)

        const token = yield* credentials.read(account("default", DEFAULT_DIR))
        assert.strictEqual(Redacted.value(token.accessToken), TOKEN)
        assert.isTrue(yield* credentials.exists(account("default", DEFAULT_DIR)))
        assert.deepStrictEqual(keychain.calls, [
          ["security", "find-generic-password", "-a", "tester", "-s", "Claude Code-credentials", "-w"],
          ["security", "find-generic-password", "-a", "tester", "-s", "Claude Code-credentials"],
        ])
      }).pipe(Effect.provide(nodeLayers)),
    )

    it.effect("prefers the file over the Keychain", () =>
      Effect.gen(function* () {
        const keychain: Keychain = { output: "", exitCode: 44, calls: [] }
        const { fs, path, claudeHome, credentials } = yield* setup("darwin", keychain)
        yield* fs.writeFileString(path.join(claudeHome, ".credentials.json"), credentialsJson(validOauth))

        const token = yield* credentials.read(account("default", DEFAULT_DIR))
        assert.strictEqual(token.subscription, "max")
        assert.deepStrictEqual(keychain.calls, [])
      }).pipe(Effect.provide(nodeLayers)),
    )

    it.effect("reports an empty Keychain lookup as missing", () =>
      Effect.gen(function* () {
        const { credentials } = yield* setup("darwin")

        const error = yield* Effect.flip(credentials.read(account("default", DEFAULT_DIR)))
        assert.strictEqual(error.reason, "missing")
        assert.isFalse(yield* credentials.exists(account("default", DEFAULT_DIR)))
      }).pipe(Effect.provide(nodeLayers)),
    )

    it.effect.each([
      {
        name: "a custom directory",
        dir: "/Users/tester/.claude-work",
        service: "Claude Code-credentials-c4394a73",
      },
      {
        name: "a decomposed directory name, in NFC form",
        dir: "/Users/tester/.claude-cafe\u0301",
        service: "Claude Code-credentials-7c53806c",
      },
    ])("reads $name from the Keychain entry Claude Code names after it", ({ dir, service }) =>
      Effect.gen(function* () {
        const keychain: Keychain = { output: credentialsJson(validOauth), exitCode: 0, calls: [] }
        const { credentials } = yield* setup("darwin", keychain)

        const token = yield* credentials.read(account("work", dir))
        assert.strictEqual(Redacted.value(token.accessToken), TOKEN)
        assert.isTrue(yield* credentials.exists(account("work", dir)))
        assert.deepStrictEqual(keychain.calls, [
          ["security", "find-generic-password", "-a", "tester", "-s", service, "-w"],
          ["security", "find-generic-password", "-a", "tester", "-s", service],
        ])
      }).pipe(Effect.provide(nodeLayers)),
    )

    it.effect("gives up on a Keychain lookup that waits on an access prompt", () =>
      Effect.gen(function* () {
        const keychain: Keychain = { output: "", exitCode: 0, calls: [], hangs: true }
        const { credentials } = yield* setup("darwin", keychain)

        const reading = yield* Effect.forkChild(
          Effect.flip(credentials.read(account("default", DEFAULT_DIR))),
        )
        const lookup = yield* Effect.forkChild(credentials.exists(account("default", DEFAULT_DIR)))
        // Both lookups have started their timeouts once the stub has seen them.
        while (keychain.calls.length < 2) yield* Effect.yieldNow
        yield* TestClock.adjust("5 seconds")
        const error = yield* Fiber.join(reading)
        assert.strictEqual(error.reason, "keychain")
        assert.strictEqual(
          error.message,
          "the Keychain did not answer within 5 seconds; allow access once by running security find-generic-password -a tester -s 'Claude Code-credentials' -w > /dev/null in a terminal and choosing Always Allow",
        )
        assert.isTrue(yield* Fiber.join(lookup))
      }).pipe(Effect.provide(nodeLayers)),
    )

    it.effect("names the Keychain account claude-code-user when USER has other characters", () =>
      Effect.gen(function* () {
        const { credentials, keychain } = yield* setup("darwin", noKeychain(), { USER: "jo smith" })

        const error = yield* Effect.flip(credentials.read(account("work", "/Users/tester/.claude-work")))
        assert.strictEqual(error.reason, "missing")
        assert.match(
          error.message,
          /^no login: .*\.credentials\.json not found, and none in the macOS Keychain$/,
        )
        assert.deepStrictEqual(keychain.calls[0]?.slice(2, 4), ["-a", "claude-code-user"])
      }).pipe(Effect.provide(nodeLayers)),
    )
  })
})
