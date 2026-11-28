import { Config, Context, Effect, FileSystem, Layer, Option, Path, Schedule } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { InstallError } from "#domain/Errors.ts"
import { isPlainArg, shellQuote } from "#domain/Format.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Paths } from "#services/Paths.ts"

const UNIT_NAME = "juggler.service"
const LAUNCHD_LABEL = "juggler.daemon"
const BOOTSTRAP_RETRIES = 25

export interface ServiceTarget {
  readonly platform: NodeJS.Platform
  readonly execPath: string
  readonly script: string | undefined
  readonly uid: number | null
}

export interface ServiceReport {
  readonly manager: "systemd" | "launchd"
  readonly file: string
  readonly installed: boolean
  readonly running: boolean
  readonly state: string
  readonly notes: ReadonlyArray<string>
}

export interface Daemon {
  readonly argv: ReadonlyArray<string>
  readonly env: ReadonlyArray<readonly [string, string]>
  readonly log: string
}

const interpreter = /^(?:node|nodejs|bun)(?:\.exe)?$/

// npx, bunx and pnpm dlx run packages from caches they prune, so a unit pointing there breaks later.
const ephemeral = /\/(?:_npx|bunx-[^/]*|dlx)\//
// Version managers keep one directory per Node version; switching versions leaves the unit on the old one.
const versionManaged =
  /\/(?:\.nvm\/versions|node-versions|\.volta\/tools|\.asdf\/installs|mise\/installs|\.nodenv\/versions|n\/versions)\//

// systemd expands %-specifiers everywhere and $VAR in ExecStart arguments (not in the executable), so
// both are doubled to stay literal.
const systemdQuote = (arg: string, dollars: boolean) => {
  const literal = arg.replace(dollars ? /[%$]/g : /%/g, (c) => c + c)
  return isPlainArg(literal) ? literal : `"${literal.replace(/["\\]/g, (c) => `\\${c}`)}"`
}

// No quoting keeps a newline from ending an Environment= line and starting a directive of its own.
const hasControl = (text: string) =>
  Array.from(text, (char) => char.charCodeAt(0)).some((code) => code < 0x20 || code === 0x7f)

const unsafeValue = (daemon: Daemon): string | null => {
  if (daemon.argv.some(hasControl)) return "the daemon command"
  if (hasControl(daemon.log)) return "the log path"
  return daemon.env.find(([key, value]) => hasControl(key) || hasControl(value))?.[0] ?? null
}

// cron runs the line with /bin/sh and turns an unescaped % into a newline.
const cronLine = (daemon: Daemon): string =>
  `@reboot ${[...daemon.env.map(([key, value]) => `${key}=${shellQuote(value)}`), ...daemon.argv.map(shellQuote)].join(" ")}`.replaceAll(
    "%",
    "\\%",
  )

export const renderUnit = (daemon: Daemon): string =>
  [
    "[Unit]",
    "Description=juggler daemon: probes Claude account usage",
    "",
    "[Service]",
    "Type=exec",
    `ExecStart=${daemon.argv.map((arg, i) => systemdQuote(arg, i > 0)).join(" ")}`,
    ...daemon.env.map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`, false)}`),
    "Restart=on-failure",
    "RestartSec=30",
    "SuccessExitStatus=130",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n")

const xml = (text: string) =>
  text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c)

const renderPlist = (daemon: Daemon): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...daemon.argv.map((arg) => `    <string>${xml(arg)}</string>`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...daemon.env.map(([key, value]) => `    <key>${xml(key)}</key><string>${xml(value)}</string>`),
    "  </dict>",
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>ThrottleInterval</key><integer>30</integer>",
    `  <key>StandardErrorPath</key><string>${xml(daemon.log)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n")

const fail = (message: string) => new InstallError({ message })

const systemctl = (...args: ReadonlyArray<string>) => ["systemctl", ["--user", ...args]] as const

interface Manager {
  readonly install: Effect.Effect<ServiceReport, InstallError>
  readonly uninstall: Effect.Effect<ServiceReport, InstallError>
  readonly status: Effect.Effect<ServiceReport, InstallError>
}

export class ServiceInstaller extends Context.Service<ServiceInstaller, Manager>()(
  "juggler/ServiceInstaller",
) {
  static readonly layerFor = (target: ServiceTarget) =>
    Layer.effect(
      ServiceInstaller,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const paths = yield* Paths
        const configs = yield* ConfigStore
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const pathVar = yield* Config.option(Config.String("PATH")).pipe(
          Effect.orElseSucceed(() => Option.none<string>()),
        )

        const script = interpreter.test(path.basename(target.execPath)) ? target.script : undefined
        const daemon: Daemon = {
          argv: [target.execPath, ...(script === undefined ? [] : [path.resolve(script)]), "daemon"],
          // The daemon must read the same files as the shell that installed it, and find `claude`.
          env: [
            ["JUGGLER_CONFIG", paths.configFile],
            ["JUGGLER_STATE_DIR", paths.stateDir],
            ...Option.match(pathVar, { onNone: () => [], onSome: (value) => [["PATH", value] as const] }),
          ],
          log: path.join(paths.stateDir, "daemon.log"),
        }

        const exitCode = (command: string, args: ReadonlyArray<string>) =>
          spawner
            .exitCode(ChildProcess.make(command, args))
            .pipe(Effect.mapError(() => fail(`could not run ${command}`)))
        const output = (command: string, args: ReadonlyArray<string>) =>
          spawner
            .string(ChildProcess.make(command, args))
            .pipe(Effect.mapError(() => fail(`could not run ${command}`)))
        const must = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>) {
          const code = yield* exitCode(command, args)
          if (code !== 0) return yield* fail(`${[command, ...args].join(" ")} failed (exit ${code})`)
        })

        const writeFile = (file: string, text: string) =>
          fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(
            Effect.andThen(fs.writeFileString(file, text, { mode: 0o644 })),
            Effect.mapError((error) => fail(`could not write ${file}: ${error.message}`)),
          )
        const removeFile = (file: string) =>
          fs
            .remove(file, { force: true })
            .pipe(Effect.mapError((error) => fail(`could not remove ${file}: ${error.message}`)))
        const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

        const requireConfig = Effect.gen(function* () {
          if (!(yield* configs.exists))
            return yield* fail(`no config at ${paths.configFile}; run juggler init first`)
        })

        const command = daemon.argv.map(shellQuote).join(" ")
        const requireDurable = Effect.suspend(() => {
          const temporary = daemon.argv.find((arg) => ephemeral.test(arg))
          return temporary === undefined
            ? Effect.void
            : Effect.fail(
                fail(
                  `${temporary} is in a package runner's cache, which is pruned; install juggler ` +
                    "globally (npm i -g @rollhome/juggler) and run juggler service install from there",
                ),
              )
        })
        const pinNotes = versionManaged.test(target.execPath)
          ? [
              `The service runs ${target.execPath}; after switching Node versions, run juggler service install again`,
            ]
          : []
        const guarded = (manager: Manager): Manager => ({
          ...manager,
          install: requireDurable.pipe(
            Effect.andThen(manager.install),
            Effect.map((report) => ({ ...report, notes: [...report.notes, ...pinNotes] })),
          ),
        })
        const requireLiteral = Effect.suspend(() => {
          const unsafe = unsafeValue(daemon)
          return unsafe === null
            ? Effect.void
            : Effect.fail(fail(`${unsafe} contains a control character, which a service file cannot hold`))
        })

        const systemd = (): Manager => {
          const file = path.join(paths.home, ".config", "systemd", "user", UNIT_NAME)
          const available = exitCode(...systemctl("show-environment")).pipe(
            Effect.map((code) => code === 0),
            Effect.orElseSucceed(() => false),
          )
          const report = (
            installed: boolean,
            state: string,
            notes: ReadonlyArray<string> = [],
          ): ServiceReport => ({
            manager: "systemd",
            file,
            installed,
            running: state === "active",
            state,
            notes,
          })
          const status = Effect.gen(function* () {
            const installed = yield* exists(file)
            if (!(yield* available)) return report(installed, "systemctl unavailable")
            const state = yield* output(...systemctl("is-active", UNIT_NAME))
            return report(installed, state.trim() || "unknown")
          })
          return {
            status,
            install: Effect.gen(function* () {
              yield* requireConfig
              yield* requireLiteral
              if (/["\\]/.test(target.execPath)) {
                return yield* fail(
                  `systemd refuses " and \\ in an executable path, so it cannot run ${target.execPath}`,
                )
              }
              if (!(yield* available)) {
                return yield* fail(
                  `systemctl --user is not available here, so juggler cannot install a service. ` +
                    `Run the daemon yourself instead, for example in tmux or from a crontab line: ${cronLine(daemon)}`,
                )
              }
              yield* writeFile(file, renderUnit(daemon))
              yield* must(...systemctl("daemon-reload"))
              yield* must(...systemctl("enable", UNIT_NAME))
              // restart, not start, so a reinstall after an upgrade replaces a daemon already running.
              yield* must(...systemctl("restart", UNIT_NAME))
              const current = yield* status
              return report(current.installed, current.state, [
                "To keep the daemon running while you are logged out: loginctl enable-linger",
              ])
            }),
            uninstall: Effect.gen(function* () {
              const usable = yield* available
              if (usable) yield* exitCode(...systemctl("disable", "--now", UNIT_NAME))
              yield* removeFile(file)
              if (usable) yield* must(...systemctl("daemon-reload"))
              return report(false, usable ? "inactive" : "systemctl unavailable")
            }),
          }
        }

        const launchd = (uid: number): Manager => {
          const file = path.join(paths.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
          const domain = `gui/${uid}`
          const service = `${domain}/${LAUNCHD_LABEL}`
          const report = (installed: boolean, state: string, running: boolean): ServiceReport => ({
            manager: "launchd",
            file,
            installed,
            running,
            state,
            notes: [`Daemon errors go to ${daemon.log}`],
          })
          const status = Effect.gen(function* () {
            const installed = yield* exists(file)
            // launchctl print writes nothing to stdout for a label that is not loaded.
            const printed = yield* output("launchctl", ["print", service])
            if (printed.trim() === "") return report(installed, "not loaded", false)
            const state = /^\s*state = (\S+)/m.exec(printed)?.[1] ?? "loaded"
            return report(installed, state, state === "running")
          })
          return {
            status,
            install: Effect.gen(function* () {
              yield* requireConfig
              yield* requireLiteral
              yield* writeFile(file, renderPlist(daemon))
              // bootstrap refuses a label that is already loaded, so a reinstall unloads it first.
              // bootout can return before launchd has torn the old job down, and bootstrap fails
              // (exit 5, or "already in progress") until it has, so it is retried for about 5 s.
              yield* exitCode("launchctl", ["bootout", service])
              const code = yield* exitCode("launchctl", ["bootstrap", domain, file]).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("200 millis"),
                  times: BOOTSTRAP_RETRIES,
                  until: (exit) => exit === 0,
                }),
              )
              if (code !== 0) {
                return yield* fail(
                  `launchctl bootstrap failed after bootout (exit ${code}); run juggler service install again`,
                )
              }
              return yield* status
            }),
            uninstall: Effect.gen(function* () {
              yield* exitCode("launchctl", ["bootout", service])
              yield* removeFile(file)
              return report(false, "not loaded", false)
            }),
          }
        }

        const unsupported = Effect.fail(
          fail(
            `juggler has no service support for ${target.platform}; run ${command} under your own supervisor`,
          ),
        )
        if (target.platform === "linux") return ServiceInstaller.of(guarded(systemd()))
        if (target.platform === "darwin" && target.uid !== null)
          return ServiceInstaller.of(guarded(launchd(target.uid)))
        return ServiceInstaller.of({ install: unsupported, uninstall: unsupported, status: unsupported })
      }),
    )

  static readonly layer = ServiceInstaller.layerFor({
    platform: process.platform,
    execPath: process.execPath,
    script: process.argv[1],
    uid: process.getuid?.() ?? null,
  })
}
