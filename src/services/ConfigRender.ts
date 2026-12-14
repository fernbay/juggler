import { Predicate } from "effect"
import { stringify } from "smol-toml"
import type { Ceilings, JugglerConfig } from "#domain/Domain.ts"
import { tilde } from "#domain/Format.ts"
import { limitFields, type Location } from "#services/ConfigFile.ts"
import pkg from "#package.json" with { type: "json" }

// The tag of the running version, so the keys described are the ones this CLI reads.
export const CONFIGURATION_DOC = `https://github.com/rollhome/juggler/blob/v${pkg.version}/docs/configuration.md`

const line = (key: string, value: string | number | boolean): string => stringify({ [key]: value }).trimEnd()

const limitLines = (c: Ceilings, inherited: Ceilings | null): Array<string> =>
  limitFields.flatMap(([key, field]) =>
    inherited !== null && c[field] === inherited[field] ? [] : [line(key, c[field])],
  )

export const render = (config: JugglerConfig, at: Location): string => {
  const pins = Object.entries(config.pins).map(([client, account]) => line(client, account))
  const rules = Object.entries(config.models).flatMap(([family, rule]) =>
    [
      `[models.${family}]`,
      rule.maxPct === null ? null : line("max_pct", rule.maxPct),
      line("deny", rule.deny),
    ].filter(Predicate.isNotNull),
  )
  const accounts = config.accounts.map((account) => [
    "[[accounts]]",
    line("name", account.name),
    ...(account.provider === "claude" ? [] : [line("provider", account.provider)]),
    line("dir", tilde(account.dir, at.home)),
    line("weight", account.weight),
    line("enabled", account.enabled),
    ...limitLines(account.ceilings, config.defaults),
  ])
  const sections = [
    [
      `# juggler configuration. Every key is described in ${CONFIGURATION_DOC}`,
      '# Account dirs are "default" or an absolute path; limits on an account override [limits].',
      '# provider is "claude" (the default), "codex" or "agy".',
    ],
    [
      "[routing]",
      '# "balance" spreads sessions by spare capacity; "ordered" fills accounts in the order listed below.',
      line("strategy", config.strategy),
      "# Used instead when the requested model's family is denied or has no open account.",
      config.fallbackModel === null
        ? '# fallback_model = "sonnet"'
        : line("fallback_model", config.fallbackModel),
      "",
      "# A pinned client uses its account whenever that account is open.",
      "[routing.pins]",
      ...(pins.length === 0 ? ['# ci = "work"'] : pins),
    ],
    [
      "# Ceilings in percent. An account at or above one takes no new sessions; at or above",
      "# slow_session_pct of its 5-hour window it takes half its usual share.",
      "[limits]",
      ...limitLines(config.defaults, null),
    ],
    [
      "# Per model family: max_pct replaces max_model_pct; deny = true never routes that family.",
      ...(rules.length === 0 ? ["# [models.opus]", "# max_pct = 90"] : rules),
    ],
    [
      "# Seconds between probes, and how long a reading stays usable after a failed probe.",
      "[daemon]",
      line("interval", config.interval),
      line("stale_after", config.staleAfter),
    ],
    [
      "# Keep idle accounts signed in with a one-line session shortly before their token expires.",
      "[keepalive]",
      line("enabled", config.keepalive.enabled),
      line("model", config.keepalive.model),
      line("claude", config.keepalive.claude),
    ],
    [
      "# The command for each provider: juggler run starts it when given none, and juggler reads",
      "# codex and agy usage through it.",
      "[commands]",
      line("claude", config.commands.claude),
      line("codex", config.commands.codex),
      line("agy", config.commands.agy),
    ],
    [
      "# Alert when a weekly or model window reaches near_full_pct; command, if set, runs for each alert.",
      "[alerts]",
      line("near_full_pct", config.alerts.nearFullPct),
      config.alerts.command === null
        ? `# command = 'notify-send juggler "$JUGGLER_ALERT"'`
        : line("command", config.alerts.command),
    ],
    ...(accounts.length === 0 ? [["# No accounts yet. Add one with: juggler account add <name>"]] : accounts),
  ]
  return `${sections.map((section) => section.join("\n")).join("\n\n")}\n`
}
