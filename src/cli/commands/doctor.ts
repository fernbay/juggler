import { Clock, Console, Effect, FileSystem, Path, Predicate, Result, Schema } from "effect"
import { Command } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import {
  type Account,
  DEFAULT_DIR,
  defaultCommands,
  type JugglerConfig,
  type ProbeFailed,
  type Reading,
} from "#domain/Domain.ts"
import type { ConfigError, CredentialsError } from "#domain/Errors.ts"
import { shellQuote, span, tilde } from "#domain/Format.ts"
import { type Provider, providers } from "#domain/Provider.ts"
import * as Layers from "#cli/Layers.ts"
import { EXIT_ERROR, ExitCode, jsonFlag, loginStep, plural, printJson, table } from "#cli/Output.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { overriddenVars, providerVars } from "#services/AccountEnv.ts"
import { Credentials, type OAuthToken, refreshable, SIGN_IN_WARN_WITHIN } from "#services/Credentials.ts"
import { Paths } from "#services/Paths.ts"
import { accountDir } from "#services/ConfigFile.ts"
import { StateStore } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"
import pkg from "#package.json" with { type: "json" }

const DAEMON_LATE_MIN = 10 * 60_000

const Level = Schema.Literals(["ok", "warn", "fail"])
type Level = typeof Level.Type

const Check = Schema.Struct({
  level: Level,
  subject: Schema.String,
  detail: Schema.String,
  next: Schema.NullOr(Schema.String),
})
type Check = typeof Check.Type

const Report = Schema.Struct({ checks: Schema.Array(Check) })

const check = (level: Level, subject: string, detail: string, next: string | null = null): Check => ({
  level,
  subject,
  detail,
  next,
})

const rank: Record<Level, number> = { ok: 0, warn: 1, fail: 2 }

const combine = (subject: string, findings: ReadonlyArray<Check>): Check => {
  const worst = findings.reduce((a, b) => (rank[b.level] > rank[a.level] ? b : a))
  return check(worst.level, subject, findings.map((f) => f.detail).join(", "), worst.next)
}

const runtime = (): Check => {
  const bun = process.versions.bun
  if (bun !== undefined) {
    const binary = !/(?:^|[\\/])bun(?:\.exe)?$/.test(process.execPath)
    return check("ok", "runtime", `juggler ${pkg.version}, ${binary ? "standalone binary, " : ""}bun ${bun}`)
  }
  const version = process.versions.node
  const detail = `juggler ${pkg.version}, node ${version}`
  const [major = 0, minor = 0] = version.split(".").map(Number)
  return major > 22 || (major === 22 && minor >= 19)
    ? check("ok", "runtime", detail)
    : check("fail", "runtime", detail, "install Node 22.19 or newer, or use a standalone binary")
}

const configCheck = Effect.gen(function* () {
  const paths = yield* Paths
  const configs = yield* ConfigStore
  const where = tilde(paths.configFile, paths.home)
  if (!(yield* configs.exists)) {
    return { config: null, result: check("fail", "config", `no config at ${where}`, "run juggler init") }
  }
  return yield* configs.load.pipe(
    Effect.match({
      onFailure: (error) => ({
        config: null,
        result: check("fail", "config", error.message, `fix ${where}, or move it aside and run juggler init`),
      }),
      onSuccess: (config: JugglerConfig) => ({
        config,
        result: check("ok", "config", `${where}, ${plural(config.accounts.length, "account")}`),
      }),
    }),
  )
})

const sameDirectory = Effect.fnUntraced(
  function* (a: string, b: string) {
    const fs = yield* FileSystem.FileSystem
    return (yield* fs.realPath(a)) === (yield* fs.realPath(b))
  },
  Effect.orElseSucceed(() => false),
)

const dirOf = (account: Account) => (account.dir === DEFAULT_DIR ? null : account.dir)

const canRefreshLogin = (login: Login | undefined, now: number): boolean =>
  login !== undefined && Result.isSuccess(login) && refreshable(login.success, now)

type Login = Result.Result<OAuthToken, CredentialsError>

const refreshStep = (account: Account, keepalive: boolean): string => {
  const dir = dirOf(account)
  const session = `run one session on it (${dir === null ? "" : `CLAUDE_CONFIG_DIR=${shellQuote(dir)} `}claude -p hi)`
  return keepalive
    ? `${session}, or let the daemon's keepalive refresh it`
    : `${session}, or enable [keepalive] so the daemon refreshes idle accounts`
}

const probeNext = (
  account: Account,
  failure: ProbeFailed,
  canRefresh: boolean,
  keepalive: boolean,
): string => {
  switch (failure.reason) {
    case "no_credentials":
    case "signed_out":
      return loginStep(account)
    case "unauthorized":
      return canRefresh ? refreshStep(account, keepalive) : loginStep(account)
    case "http_error":
      return "the usage service answered with an error; try again in a few minutes"
    case "network":
      return "check the network connection and any proxy settings"
    case "bad_response":
      return account.provider === "claude"
        ? "the undocumented endpoint may have changed; check for a newer juggler"
        : `the ${account.provider} usage output may have changed; check for a newer juggler`
    case "unavailable":
      return `install ${providers[account.provider].product}, or set commands.${account.provider} in the config`
  }
}

const failureLevel = (failure: ProbeFailed, canRefresh: boolean): Level =>
  canRefresh && failure.reason === "unauthorized" ? "warn" : "fail"

const probeCheck = (account: Account, reading: Reading, canRefresh: boolean, keepalive: boolean): Check =>
  Predicate.isTagged(reading, "Usage")
    ? check("ok", "", "probe ok")
    : check(
        failureLevel(reading, canRefresh),
        "",
        `probe failed: ${reading.reason}`,
        probeNext(account, reading, canRefresh, keepalive),
      )

const credentialsNext = (account: Account, error: CredentialsError): string =>
  error.reason === "keychain"
    ? "juggler reads macOS logins with the security command; check that security runs, or put the login in a .credentials.json in the account's directory"
    : loginStep(account)

const accountCheck = Effect.fnUntraced(function* (
  account: Account,
  keepalive: boolean,
  now: number,
  login: Login | undefined,
  reading: Reading | undefined,
) {
  if (!account.enabled) return check("ok", account.name, "disabled, not checked")
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const paths = yield* Paths
  const isDefault = account.dir === DEFAULT_DIR
  const dir = accountDir(account, { path, home: paths.home })
  const relogin = loginStep(account)

  if (!(yield* fs.exists(dir).pipe(Effect.orElseSucceed(() => false)))) {
    return check("fail", account.name, `${tilde(dir, paths.home)} does not exist`, relogin)
  }
  // Codex and agy read their own logins, so their probe is the whole check.
  if (login === undefined) {
    const found =
      reading === undefined
        ? check("fail", "", "no login", relogin)
        : probeCheck(account, reading, false, false)
    return combine(account.name, [check("ok", "", account.provider), found])
  }
  const findings: Array<Check> = []
  if (!isDefault && (yield* sameDirectory(dir, paths.claudeHome))) {
    findings.push(
      check(
        "warn",
        account.name,
        `${tilde(dir, paths.home)} is ~/.claude, and Claude Code reads .claude.json from inside it when it is set explicitly`,
        `write dir = "default" for ${account.name} in the config`,
      ),
    )
  }

  if (Result.isFailure(login)) {
    return combine(account.name, [
      ...findings,
      check("fail", "", login.failure.message, credentialsNext(account, login.failure)),
    ])
  }
  const { expiresAt, refreshExpiresAt, subscription } = login.success
  const canRefresh = canRefreshLogin(login, now)
  findings.push(check("ok", "", subscription === null ? "login" : `login (${subscription})`))

  if (expiresAt !== null) {
    findings.push(
      expiresAt > now
        ? check("ok", "", `token ${span(expiresAt - now)} left`)
        : check(
            "warn",
            "",
            `token expired ${span(now - expiresAt)} ago`,
            canRefresh ? refreshStep(account, keepalive) : relogin,
          ),
    )
  }
  if (refreshExpiresAt !== null) {
    const left = refreshExpiresAt - now
    if (left <= 0) findings.push(check("fail", "", "sign-in expired", relogin))
    else if (left < SIGN_IN_WARN_WITHIN)
      findings.push(check("warn", "", `sign-in expires in ${span(left)}`, relogin))
    else findings.push(check("ok", "", `sign-in ${span(left)} left`))
  }
  if (reading !== undefined) findings.push(probeCheck(account, reading, canRefresh, keepalive))
  return combine(account.name, findings)
})

const probeAll = Effect.fnUntraced(function* (config: JugglerConfig) {
  const credentials = yield* Credentials
  const ready = yield* Effect.filter(
    config.accounts.filter((account) => account.enabled),
    (account) => credentials.exists(account),
  )
  const api = yield* UsageApi
  const probe = (account: Account) =>
    Effect.map(api.probe(account, config.commands), (reading) => ({ account, reading }))
  return yield* Effect.forEach(ready, probe, { concurrency: "unbounded" })
}, Effect.provide(UsageApi.layer))

type Probes = Result.Result<
  ReadonlyArray<{ readonly account: Account; readonly reading: Reading }>,
  ConfigError
>

const endpointCheck = (
  probes: Probes,
  canRefresh: (account: Account) => boolean,
  keepalive: boolean,
): Check => {
  if (Result.isFailure(probes))
    return check("fail", "endpoint", probes.failure.message, "unset JUGGLER_USAGE_URL")
  const all = probes.success
  if (all.length === 0) return check("warn", "endpoint", "not probed: no account has a login")
  const answered = all.filter(({ reading }) => Predicate.isTagged(reading, "Usage"))
  if (answered.length > 0) {
    return check("ok", "endpoint", `answered for ${answered.map(({ account }) => account.name).join(", ")}`)
  }
  const failures = all.flatMap(({ account, reading }) =>
    Predicate.isTagged(reading, "ProbeFailed") ? [{ account, reading }] : [],
  )
  const first = failures[0]
  return check(
    failures.every(({ account, reading }) => failureLevel(reading, canRefresh(account)) === "warn")
      ? "warn"
      : "fail",
    "endpoint",
    `no answer for any account (${[...new Set(failures.map(({ reading }) => reading.reason))].join(", ")})`,
    first === undefined
      ? null
      : probeNext(first.account, first.reading, canRefresh(first.account), keepalive),
  )
}

const daemonCheck = Effect.fnUntraced(function* (interval: number, now: number) {
  const state = yield* Effect.result((yield* StateStore).read)
  if (Result.isFailure(state)) return check("fail", "daemon", state.failure.message)
  const { tickedAt } = state.success
  const start = "run juggler service install, or juggler daemon in a terminal you keep open"
  if (tickedAt === null) return check("warn", "daemon", "has not probed yet", start)
  const age = now - tickedAt
  return age > Math.max(3 * interval * 1000, DAEMON_LATE_MIN)
    ? check("warn", "daemon", `last probe ${span(age)} ago`, `check juggler service status; ${start}`)
    : check("ok", "daemon", `last probe ${span(age)} ago`)
})

const cliCheck = Effect.fnUntraced(function* (subject: string, command: string, fix: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make(command, ["--version"], { stdin: "ignore" })).pipe(
    Effect.timeout("10 seconds"),
    Effect.match({
      onSuccess: (output) => check("ok", subject, output.trim().split("\n")[0] || command),
      onFailure: () => check("fail", subject, `could not run ${command} --version`, fix),
    }),
  )
})

// Claude is checked even without a config, since it is what juggler run starts by default.
const cliChecks = (config: JugglerConfig | null) => {
  const used = new Set<Provider>(["claude"])
  for (const account of config?.accounts ?? []) if (account.enabled) used.add(account.provider)
  const commands = config?.commands ?? defaultCommands
  const checks = [...used].map((provider) =>
    cliCheck(
      provider,
      commands[provider],
      commands[provider] === defaultCommands[provider]
        ? `install ${providers[provider].product} and put ${provider} on PATH`
        : `fix commands.${provider} in the config`,
    ),
  )
  if (config !== null && config.keepalive.enabled && config.keepalive.claude !== commands.claude) {
    checks.push(cliCheck("keepalive", config.keepalive.claude, "fix keepalive.claude in the config"))
  }
  return Effect.all(checks)
}

const environmentChecks = Effect.gen(function* () {
  const set = yield* overriddenVars
  const switches = yield* providerVars
  if (set.length === 0 && switches.length === 0) {
    return [check("ok", "environment", "no API key, token or provider overrides")]
  }
  return [
    ...set.map((name) =>
      check(
        "warn",
        "environment",
        `${name} is set`,
        "juggler run removes it, but a claude started directly uses it instead of the account's login",
      ),
    ),
    ...switches.map((name) =>
      check(
        "warn",
        "environment",
        `${name} is on`,
        "juggler run refuses to start a session until it is unset",
      ),
    ),
  ]
})

const render = (checks: ReadonlyArray<Check>): string =>
  table(
    checks.flatMap((c) => [
      [c.level, c.subject, c.detail],
      ...(c.next === null ? [] : [["", "", `next: ${c.next}`]]),
    ]),
  )

export const doctor = Command.make(
  "doctor",
  { json: jsonFlag },
  Effect.fn("cli.doctor")(function* ({ json }) {
    const now = yield* Clock.currentTimeMillis
    const { config, result } = yield* configCheck
    const checks: Array<Check> = [runtime(), result]
    if (config !== null) {
      const credentials = yield* Credentials
      const logins = new Map(
        yield* Effect.forEach(
          config.accounts.filter((account) => account.enabled && account.provider === "claude"),
          (account) =>
            Effect.map(Effect.result(credentials.read(account)), (login) => [account.name, login] as const),
        ),
      )
      const probes = yield* Effect.result(probeAll(config))
      const readings = new Map(
        Result.getOrElse(probes, () => []).map(({ account, reading }) => [account.name, reading] as const),
      )
      checks.push(
        ...(yield* Effect.forEach(config.accounts, (account) =>
          accountCheck(
            account,
            config.keepalive.enabled,
            now,
            logins.get(account.name),
            readings.get(account.name),
          ),
        )),
      )
      if (config.accounts.some((account) => account.provider === "claude")) {
        const claudeProbes = Result.map(probes, (all) =>
          all.filter(({ account }) => account.provider === "claude"),
        )
        checks.push(
          endpointCheck(
            claudeProbes,
            (account) => canRefreshLogin(logins.get(account.name), now),
            config.keepalive.enabled,
          ),
        )
      }
    }
    checks.push(yield* daemonCheck(config?.interval ?? 180, now))
    checks.push(...(yield* cliChecks(config)))
    checks.push(...(yield* environmentChecks))

    yield* json ? printJson(Report, { checks }) : Console.log(render(checks))
    if (checks.some((c) => c.level === "fail")) return yield* new ExitCode({ code: EXIT_ERROR })
  }),
).pipe(
  Command.withShortDescription("Check logins, tokens, usage probes, the daemon and the CLIs"),
  Command.withDescription(
    "Check the runtime, the config, every account's login and one usage probe for each, a Claude " +
      "login's token and sign-in, the Claude usage endpoint, the daemon, each provider's CLI and the " +
      "environment. Each line says ok, warn or fail, with the next step. Exits with 1 when anything fails.",
  ),
  Command.provide(Layers.routing),
)
