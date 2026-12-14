import { Result } from "effect"
import {
  Account,
  Ceilings,
  JugglerConfig,
  Marker,
  type Reading,
  StateFile,
  Usage,
  UsageWindow,
} from "#domain/Domain.ts"
import { HOUR, MINUTE } from "#domain/Format.ts"
import { resolve, type RouteInput, verdicts } from "#routing/Router.ts"

export const NOW = 1_800_000_000_000

export const account = (name: string, extra: Partial<ConstructorParameters<typeof Account>[0]> = {}) =>
  new Account({
    name,
    dir: `/accounts/${name}`,
    weight: 1,
    enabled: true,
    ceilings: Ceilings.defaults,
    ...extra,
  })

export const config = (extra: Partial<ConstructorParameters<typeof JugglerConfig>[0]> = {}) =>
  new JugglerConfig({
    path: "/config/juggler.toml",
    accounts: [account("work"), account("personal")],
    strategy: "balance",
    fallbackModel: null,
    pins: {},
    models: {},
    defaults: Ceilings.defaults,
    interval: 60,
    staleAfter: 900,
    keepalive: { enabled: false, model: "haiku", claude: "claude" },
    alerts: { nearFullPct: 90, command: null },
    ...extra,
  })

export const window = (pct: number, hoursToReset: number | null = 100) =>
  new UsageWindow({ pct, resetsAt: hoursToReset === null ? null : NOW + hoursToReset * HOUR })

export const usage = (extra: Partial<ConstructorParameters<typeof Usage>[0]> = {}) =>
  new Usage({ at: NOW, session: null, weekly: null, models: {}, locked: false, ...extra })

export const marker = (accountName: string, family: string | null, until = NOW + HOUR) =>
  new Marker({
    account: accountName,
    family,
    setAt: NOW - MINUTE,
    until,
    statedReset: null,
    reason: "usage limit",
  })

interface Setup {
  readonly config?: JugglerConfig
  readonly readings?: Record<string, Reading>
  readonly lastUsage?: Record<string, Usage>
  readonly markers?: ReadonlyArray<Marker>
  readonly withCredentials?: ReadonlyArray<string>
}

export const input = (setup: Setup = {}): RouteInput => {
  const cfg = setup.config ?? config()
  return {
    config: cfg,
    state: new StateFile({
      ...StateFile.empty,
      readings: setup.readings ?? {},
      lastUsage: setup.lastUsage ?? {},
    }),
    markers: setup.markers ?? [],
    now: NOW,
    withCredentials: new Set(setup.withCredentials ?? cfg.accounts.map((a) => a.name)),
  }
}

export const only = (
  setup: Omit<Setup, "config"> & { readonly account?: Account; readonly models?: JugglerConfig["models"] },
) =>
  input({
    ...setup,
    config: config({ accounts: [setup.account ?? account("work")], models: setup.models ?? {} }),
  })

export const verdictOf = (routeInput: RouteInput, family: string | null) => {
  const [verdict] = verdicts(routeInput, family, "claude")
  if (verdict === undefined) throw new Error("no verdict")
  return verdict
}

export const decide = (routeInput: RouteInput, client: string | null, model: string | null) => {
  const result = resolve(routeInput, { client, model })
  if (Result.isFailure(result)) throw new Error(`no route: ${result.failure.message}`)
  return result.success
}

export const noRoute = (routeInput: RouteInput, client: string | null, model: string | null) => {
  const result = resolve(routeInput, { client, model })
  if (Result.isSuccess(result)) throw new Error(`routed to ${result.success.account}`)
  return result.failure
}

export const four = (extra: Partial<ConstructorParameters<typeof JugglerConfig>[0]> = {}) =>
  config({ accounts: [account("a"), account("b"), account("c"), account("d")], ...extra })
