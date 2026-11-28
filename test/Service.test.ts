import { NodeServices } from "@effect/platform-node"
import { assert, describe, it } from "@effect/vitest"
import {
  ConfigProvider,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Path,
  PlatformError,
  type Scope,
  Stream,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { TestClock } from "effect/testing"
import { ServiceInstaller, type ServiceTarget, renderUnit } from "#install/Service.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Paths } from "#services/Paths.ts"
import { failureMessage, unused } from "#test/support/Checks.ts"

interface Reply {
  readonly code?: number
  readonly out?: string
  readonly missing?: boolean
}

// Keyed by the command line; anything not listed exits 0 with no output. A list answers the calls in
// order and repeats its last reply.
type Replies = Record<string, Reply | ReadonlyArray<Reply>>

const argvOf = (command: ChildProcess.Command) =>
  ChildProcess.isStandardCommand(command) ? [command.command, ...command.args.map(String)].join(" ") : ""

const notFound = (command: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "ChildProcess",
    method: "spawn",
    description: command,
  })

const stubSpawner = (replies: Replies, calls: Array<string>) => {
  const answer = (command: ChildProcess.Command) =>
    Effect.suspend(() => {
      const argv = argvOf(command)
      const seen = calls.filter((call) => call === argv).length
      calls.push(argv)
      const listed = replies[argv] ?? {}
      const reply = Array.isArray(listed) ? (listed[Math.min(seen, listed.length - 1)] ?? {}) : listed
      return reply.missing === true ? Effect.fail(notFound(argv)) : Effect.succeed(reply)
    })
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.ChildProcessSpawner.of({
      spawn: unused,
      exitCode: (command) => Effect.map(answer(command), (r) => ChildProcessSpawner.ExitCode(r.code ?? 0)),
      string: (command) => Effect.map(answer(command), (r) => r.out ?? ""),
      lines: unused,
      streamString: () => Stream.die("unexpected child process"),
      streamLines: () => Stream.die("unexpected child process"),
    }),
  )
}

const linux: ServiceTarget = {
  platform: "linux",
  execPath: "/opt/node/bin/node",
  script: "/opt/juggler/dist/juggler.js",
  uid: 1000,
}

const setup = Effect.fn(function* (
  target: ServiceTarget,
  replies: Replies = {},
  options: { readonly config?: boolean; readonly pathVar?: string } = {},
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "juggler-service-" })
  const configFile = path.join(home, ".config", "juggler", "config.toml")
  if (options.config !== false) {
    yield* fs.makeDirectory(path.dirname(configFile), { recursive: true })
    yield* fs.writeFileString(configFile, "")
  }
  const paths = Layer.succeed(
    Paths,
    Paths.of({
      home,
      configFile,
      stateDir: path.join(home, "state"),
      claudeHome: path.join(home, ".claude"),
    }),
  )
  const calls: Array<string> = []
  const installer = yield* Effect.gen(function* () {
    return yield* ServiceInstaller
  }).pipe(
    Effect.provide(
      ServiceInstaller.layerFor(target).pipe(
        Layer.provide(
          Layer.mergeAll(ConfigStore.layer.pipe(Layer.provideMerge(paths)), stubSpawner(replies, calls)),
        ),
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { PATH: options.pathVar ?? "/usr/bin:/opt/my tools/bin" } }),
          ),
        ),
      ),
    ),
  )
  return {
    fs,
    home,
    installer,
    calls,
    unit: path.join(home, ".config", "systemd", "user", "juggler.service"),
  }
})

// The install writes its file for real, so the test clock only moves once the first attempt has run.
const untilCalled = (calls: ReadonlyArray<string>, argv: string) =>
  Effect.yieldNow.pipe(Effect.repeat({ until: () => calls.includes(argv) }))

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe("ServiceInstaller on systemd", () => {
  it.effect("writes a unit for the running executable and enables it", () =>
    run(
      Effect.gen(function* () {
        const { fs, home, installer, calls, unit } = yield* setup(linux, {
          "systemctl --user is-active juggler.service": { out: "active\n" },
        })
        const report = yield* installer.install
        assert.deepInclude(report, { manager: "systemd", file: unit, installed: true, running: true })
        assert.deepStrictEqual(calls, [
          "systemctl --user show-environment",
          "systemctl --user daemon-reload",
          "systemctl --user enable juggler.service",
          "systemctl --user restart juggler.service",
          "systemctl --user show-environment",
          "systemctl --user is-active juggler.service",
        ])
        const text = yield* fs.readFileString(unit)
        assert.include(text, "ExecStart=/opt/node/bin/node /opt/juggler/dist/juggler.js daemon\n")
        assert.include(text, `Environment=JUGGLER_CONFIG=${home}/.config/juggler/config.toml\n`)
        assert.include(text, `Environment=JUGGLER_STATE_DIR=${home}/state\n`)
        assert.include(text, 'Environment="PATH=/usr/bin:/opt/my tools/bin"\n')
        assert.include(text, "SuccessExitStatus=130\n")
        assert.include(text, "WantedBy=default.target")
      }),
    ),
  )

  it.effect("runs a standalone binary directly", () =>
    run(
      Effect.gen(function* () {
        const { fs, installer, unit } = yield* setup({
          ...linux,
          execPath: "/usr/local/bin/juggler",
          script: "/x",
        })
        yield* installer.install
        assert.include(yield* fs.readFileString(unit), "ExecStart=/usr/local/bin/juggler daemon\n")
      }),
    ),
  )

  it.effect("refuses a script in a package runner's cache", () =>
    run(
      Effect.gen(function* () {
        const { fs, installer, calls, unit } = yield* setup({
          ...linux,
          script: "/home/u/.npm/_npx/0123abcd/node_modules/@rollhome/juggler/dist/juggler.js",
        })
        assert.match(failureMessage(yield* Effect.exit(installer.install)), /package runner's cache/)
        assert.deepStrictEqual(calls, [])
        assert.isFalse(yield* fs.exists(unit))
      }),
    ),
  )

  it.effect("notes that a Node from a version manager is pinned in the unit", () =>
    run(
      Effect.gen(function* () {
        const { installer } = yield* setup({
          ...linux,
          execPath: "/home/u/.nvm/versions/node/v24.1.0/bin/node",
        })
        const report = yield* installer.install
        assert.isTrue(report.notes.some((note) => note.includes("after switching Node versions")))
      }),
    ),
  )

  it.effect("explains the alternative and writes nothing without systemctl", () =>
    run(
      Effect.gen(function* () {
        const { fs, home, installer, unit } = yield* setup(
          linux,
          { "systemctl --user show-environment": { missing: true } },
          { pathVar: "/usr/bin:/opt/100%/bin" },
        )
        const exit = yield* Effect.exit(installer.install)
        assert.match(failureMessage(exit), /systemctl --user is not available/)
        assert.include(
          failureMessage(exit),
          `@reboot JUGGLER_CONFIG=${home}/.config/juggler/config.toml JUGGLER_STATE_DIR=${home}/state ` +
            "PATH='/usr/bin:/opt/100\\%/bin' /opt/node/bin/node /opt/juggler/dist/juggler.js daemon",
        )
        assert.isFalse(yield* fs.exists(unit))
        assert.deepInclude(yield* installer.status, { installed: false, state: "systemctl unavailable" })
      }),
    ),
  )

  it.effect("refuses a value with a control character instead of writing it into the unit", () =>
    run(
      Effect.gen(function* () {
        const { fs, installer, calls, unit } = yield* setup(
          linux,
          {},
          {
            pathVar: "/usr/bin\nExecStartPre=/bin/sh -c 'touch /tmp/juggler-test'",
          },
        )
        assert.match(
          failureMessage(yield* Effect.exit(installer.install)),
          /PATH contains a control character/,
        )
        assert.isFalse(yield* fs.exists(unit))
        assert.notInclude(calls, "systemctl --user daemon-reload")
      }),
    ),
  )

  it.effect("refuses an executable path that systemd cannot run", () =>
    run(
      Effect.gen(function* () {
        const { fs, installer, unit } = yield* setup({ ...linux, execPath: '/opt/a"b/node' })
        assert.match(failureMessage(yield* Effect.exit(installer.install)), /systemd refuses " and \\/)
        assert.isFalse(yield* fs.exists(unit))
      }),
    ),
  )

  it.effect("refuses to install before juggler init", () =>
    run(
      Effect.gen(function* () {
        const { installer, calls } = yield* setup(linux, {}, { config: false })
        assert.match(failureMessage(yield* Effect.exit(installer.install)), /run juggler init first/)
        assert.deepStrictEqual(calls, [])
      }),
    ),
  )

  it.effect("reports a failed systemctl step", () =>
    run(
      Effect.gen(function* () {
        const { installer } = yield* setup(linux, {
          "systemctl --user restart juggler.service": { code: 1 },
        })
        assert.match(
          failureMessage(yield* Effect.exit(installer.install)),
          /systemctl --user restart juggler.service failed \(exit 1\)/,
        )
      }),
    ),
  )

  it.effect("uninstalls: disables, removes the unit and reloads", () =>
    run(
      Effect.gen(function* () {
        const { fs, installer, calls, unit } = yield* setup(linux)
        yield* installer.install
        calls.length = 0
        const report = yield* installer.uninstall
        assert.deepInclude(report, { installed: false, running: false })
        assert.isFalse(yield* fs.exists(unit))
        assert.deepStrictEqual(calls, [
          "systemctl --user show-environment",
          "systemctl --user disable --now juggler.service",
          "systemctl --user daemon-reload",
        ])
      }),
    ),
  )
})

describe("ServiceInstaller on launchd", () => {
  const mac: ServiceTarget = { ...linux, platform: "darwin", uid: 501 }

  it.effect("writes a launch agent and bootstraps it in the user's domain", () =>
    run(
      Effect.gen(function* () {
        const { fs, home, installer, calls } = yield* setup(mac, {
          "launchctl print gui/501/juggler.daemon": {
            out: "gui/501/juggler.daemon = {\n\tstate = running\n}",
          },
        })
        const report = yield* installer.install
        const plist = `${home}/Library/LaunchAgents/juggler.daemon.plist`
        assert.deepInclude(report, { manager: "launchd", file: plist, installed: true, running: true })
        assert.deepStrictEqual(calls, [
          "launchctl bootout gui/501/juggler.daemon",
          `launchctl bootstrap gui/501 ${plist}`,
          "launchctl print gui/501/juggler.daemon",
        ])
        const text = yield* fs.readFileString(plist)
        assert.include(text, "<string>/opt/node/bin/node</string>")
        assert.include(text, "<string>/opt/juggler/dist/juggler.js</string>")
        assert.include(text, "<string>daemon</string>")
        assert.include(text, "<key>PATH</key><string>/usr/bin:/opt/my tools/bin</string>")
      }),
    ),
  )

  it.effect("retries bootstrap while the job that bootout removed is still going away", () =>
    run(
      Effect.gen(function* () {
        const replies: Replies = {
          "launchctl print gui/501/juggler.daemon": {
            out: "gui/501/juggler.daemon = {\n\tstate = running\n}",
          },
        }
        const { home, installer, calls } = yield* setup(mac, replies)
        const plist = `${home}/Library/LaunchAgents/juggler.daemon.plist`
        replies[`launchctl bootstrap gui/501 ${plist}`] = [{ code: 5 }, { code: 0 }]
        const fiber = yield* Effect.forkChild(installer.install)
        yield* untilCalled(calls, `launchctl bootstrap gui/501 ${plist}`)
        yield* TestClock.adjust("200 millis")
        const report = yield* Fiber.join(fiber)
        assert.deepInclude(report, { installed: true, running: true })
        assert.deepStrictEqual(calls, [
          "launchctl bootout gui/501/juggler.daemon",
          `launchctl bootstrap gui/501 ${plist}`,
          `launchctl bootstrap gui/501 ${plist}`,
          "launchctl print gui/501/juggler.daemon",
        ])
      }),
    ),
  )

  it.effect("gives up on bootstrap after about 5 seconds", () =>
    run(
      Effect.gen(function* () {
        const replies: Replies = {}
        const { home, installer, calls } = yield* setup(mac, replies)
        const bootstrap = `launchctl bootstrap gui/501 ${home}/Library/LaunchAgents/juggler.daemon.plist`
        replies[bootstrap] = { code: 5 }
        const fiber = yield* Effect.forkChild(Effect.exit(installer.install))
        yield* untilCalled(calls, bootstrap)
        yield* TestClock.adjust("5 seconds")
        const exit = yield* Fiber.join(fiber)
        assert.match(
          failureMessage(exit),
          /launchctl bootstrap failed after bootout \(exit 5\); run juggler service install again/,
        )
        assert.strictEqual(calls.filter((call) => call.startsWith("launchctl bootstrap")).length, 26)
        assert.notInclude(calls, "launchctl print gui/501/juggler.daemon")
      }),
    ),
  )

  it.effect("reports an agent that is not loaded", () =>
    run(
      Effect.gen(function* () {
        const { installer } = yield* setup(mac)
        assert.deepInclude(yield* installer.status, { installed: false, running: false, state: "not loaded" })
      }),
    ),
  )
})

describe("ServiceInstaller elsewhere", () => {
  it.effect("fails with a plain sentence", () =>
    run(
      Effect.gen(function* () {
        const { installer } = yield* setup({ ...linux, platform: "win32" })
        assert.match(failureMessage(yield* Effect.exit(installer.status)), /no service support for win32/)
      }),
    ),
  )
})

describe("renderUnit", () => {
  it("keeps % and $ literal and quotes arguments with spaces", () => {
    const text = renderUnit({
      argv: ["/opt/my $apps%/node", "/srv/100%/$HOME/juggler.js", "daemon"],
      env: [["PATH", "/a b:$PATH%"]],
      log: "/tmp/log",
    })
    assert.include(text, "Type=exec\n")
    // systemd never expands $ in the executable, so only its % is doubled.
    assert.include(text, 'ExecStart="/opt/my $apps%%/node" "/srv/100%%/$$HOME/juggler.js" daemon\n')
    assert.include(text, 'Environment="PATH=/a b:$PATH%%"\n')
  })
})
