import { Array as Arr, Predicate, Result } from "effect"
import {
  Decision,
  type Account,
  type JugglerConfig,
  type Marker,
  type StateFile,
  type Usage,
  type UsageWindow,
  Verdict,
} from "#domain/Domain.ts"
import { NoRoute } from "#domain/Errors.ts"
import { HOUR, span, stamp } from "#domain/Format.ts"
import { familyOf, familyProviders, knownFamilies, providerOf } from "#domain/Model.ts"
import { type Provider, providers } from "#domain/Provider.ts"

export interface RouteInput {
  readonly config: JugglerConfig
  readonly state: StateFile
  readonly markers: ReadonlyArray<Marker>
  readonly now: number
  readonly withCredentials: ReadonlySet<string>
}

export interface RouteRequest {
  readonly client: string | null
  readonly model: string | null
  // Default: the provider of the model's family, else claude.
  readonly provider?: Provider | null
}

const MIN_HOURS_TO_RESET = 0.25

type Gate =
  | { readonly kind: "open"; readonly rate: number; readonly why: string }
  | { readonly kind: "unknown"; readonly why: string }
  | { readonly kind: "closed"; readonly why: string }

const open = (rate: number, why: string): Gate => ({ kind: "open", rate, why })
const unknown = (why: string): Gate => ({ kind: "unknown", why })
const closed = (why: string): Gate => ({ kind: "closed", why })

const hoursToReset = (window: UsageWindow, now: number): number =>
  Math.max(((window.resetsAt ?? now + HOUR) - now) / HOUR, MIN_HOURS_TO_RESET)

const pct1 = (value: number): string => `${Math.round(value * 10) / 10}%`

const activeMarker = (input: RouteInput, account: string, family: string | null): Marker | undefined =>
  input.markers.find(
    (marker) =>
      marker.account === account &&
      marker.until > input.now &&
      (marker.family === null || marker.family === family),
  )

const modelCeiling = (input: RouteInput, account: Account, family: string) =>
  input.config.models[family]?.maxPct ?? account.ceilings.model

interface Ceiling {
  readonly name: string
  readonly window: UsageWindow
  readonly ceiling: number
}

// The windows that can close the account, in the order they are reported. The 5-hour window only
// counts while its reset is ahead, because it then empties within hours.
const ceilingsOf = (input: RouteInput, account: Account, usage: Usage, family: string | null) => {
  const { ceilings } = account
  const modelWindow = family === null ? undefined : usage.models[family]
  const modelSession = family === null ? undefined : usage.sessions?.[family]
  const checks: Array<Ceiling & { readonly needsReset: boolean }> = []
  if (usage.session !== null)
    checks.push({ name: "5-hour", window: usage.session, ceiling: ceilings.session, needsReset: true })
  if (family !== null && modelSession !== undefined)
    checks.push({
      name: `${family} 5-hour`,
      window: modelSession,
      ceiling: ceilings.session,
      needsReset: true,
    })
  if (usage.weekly !== null)
    checks.push({ name: "weekly", window: usage.weekly, ceiling: ceilings.weekly, needsReset: false })
  if (family !== null && modelWindow !== undefined) {
    checks.push({
      name: `${family} weekly`,
      window: modelWindow,
      ceiling: modelCeiling(input, account, family),
      needsReset: false,
    })
  }
  return checks
}

const resetAhead = (window: UsageWindow, now: number): window is UsageWindow & { resetsAt: number } =>
  window.resetsAt !== null && window.resetsAt > now

const usageGate = (input: RouteInput, account: Account, usage: Usage, family: string | null): Gate => {
  const { ceilings } = account
  const { now } = input
  if (usage.locked) return closed("locked")

  const full = ceilingsOf(input, account, usage, family).find(
    ({ window, ceiling, needsReset }) => window.pct >= ceiling && (!needsReset || resetAhead(window, now)),
  )
  if (full !== undefined) {
    return closed(`${full.name} at ${pct1(full.window.pct)} (ceiling ${pct1(full.ceiling)})`)
  }

  let rate = 1
  const weekly = usage.weekly
  if (weekly !== null) rate = (ceilings.weekly - weekly.pct) / hoursToReset(weekly, now)
  const modelWindow = family === null ? undefined : usage.models[family]
  if (family !== null && modelWindow !== undefined) {
    const ceiling = modelCeiling(input, account, family)
    rate = Math.min(rate, (ceiling - modelWindow.pct) / hoursToReset(modelWindow, now))
  }

  const session = [usage.session, family === null ? undefined : usage.sessions?.[family]]
    .filter(Predicate.isNotNullish)
    .find((window) => window.pct >= ceilings.slowSession)
  if (session !== undefined) {
    return open(rate * 0.5, `open, ${pct1(rate * 0.5)}/h (halved: 5-hour at ${pct1(session.pct)})`)
  }
  return open(rate, `open, ${pct1(rate)}/h`)
}

// Usage only rises until a window resets, so an old reading that showed a window at its ceiling,
// with that reset still ahead, still closes the account. Anything else it showed may have changed.
const staleGate = (input: RouteInput, account: Account, usage: Usage, family: string | null): Gate => {
  const { now } = input
  for (const { name, window, ceiling } of ceilingsOf(input, account, usage, family)) {
    if (window.pct >= ceiling && resetAhead(window, now)) {
      return closed(
        `${name} at ${pct1(window.pct)} until ${stamp(window.resetsAt)} (last reading ${span(now - usage.at)} ago)`,
      )
    }
  }
  return unknown("reading is stale")
}

const accountGate = (input: RouteInput, account: Account, requested: string | null): Gate => {
  const family = requested ?? providers[account.provider].defaultFamily
  if (!account.enabled) return closed("disabled")
  if (!input.withCredentials.has(account.name)) return closed("no credentials")

  // A marker is first-hand evidence from a rejected session, so it closes the account even when
  // the last probe failed or went stale.
  const marker = activeMarker(input, account.name, family)
  if (marker !== undefined) return closed(`limited until ${stamp(marker.until)}: ${marker.reason}`)

  const reading = input.state.readings[account.name]
  if (reading === undefined) return unknown("no reading")
  if (Predicate.isTagged(reading, "ProbeFailed")) {
    // A dead login fails every session it is given, so it takes none until the next probe succeeds.
    if (reading.reason === "signed_out") return closed("sign-in expired; run /login")
    if (reading.reason === "no_credentials") return closed("login unreadable")
    if (reading.reason === "unavailable") return closed(reading.detail)
    const last = input.state.lastUsage?.[account.name]
    const gate = last === undefined ? undefined : staleGate(input, account, last, family)
    return gate?.kind === "closed" ? gate : unknown(`probe failed: ${reading.reason}`)
  }
  if (input.now - reading.at > input.config.staleAfter * 1000) {
    return staleGate(input, account, reading, family)
  }
  return usageGate(input, account, reading, family)
}

interface Assessed {
  readonly account: Account
  readonly verdict: Verdict
}

const assess = (input: RouteInput, family: string | null, provider: Provider): ReadonlyArray<Assessed> => {
  const accounts = input.config.accounts.filter((account) => account.provider === provider)
  const gates = accounts.map((account) => ({
    account,
    gate: accountGate(input, account, family),
  }))
  const known = gates.flatMap(({ gate }) => (gate.kind === "open" ? [gate.rate] : []))
  const fill = known.length === 0 ? 1 : known.reduce((sum, rate) => sum + rate, 0) / known.length

  return gates.map(({ account, gate }) => {
    const verdict = (weight: number, isUnknown: boolean, why: string) =>
      new Verdict({ account: account.name, weight, open: weight > 0, unknown: isUnknown, why })
    switch (gate.kind) {
      case "closed":
        return { account, verdict: verdict(0, false, gate.why) }
      case "unknown":
        return { account, verdict: verdict(fill * account.weight, true, `${gate.why}, average share`) }
      case "open":
        return { account, verdict: verdict(gate.rate * account.weight, false, gate.why) }
    }
  })
}

export const verdicts = (
  input: RouteInput,
  family: string | null,
  provider: Provider,
): ReadonlyArray<Verdict> => assess(input, family, provider).map(({ verdict }) => verdict)

// FNV-1a alone leaves names that differ only in their last byte (worker-1, worker-2) within a few
// percent of each other; the murmur3 fmix32 finaliser spreads them over the whole range.
const placement = (client: string): number => {
  let h = 0x811c9dc5
  for (const byte of new TextEncoder().encode(client)) {
    h = Math.imul(h ^ byte, 0x01000193) >>> 0
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return h >>> 0
}

interface Choice {
  readonly account: Account
  readonly why: string
}

type Candidates = Arr.NonEmptyReadonlyArray<Assessed>

const place = (candidates: Candidates, client: string): Choice => {
  const total = candidates.reduce((sum, { verdict }) => sum + verdict.weight, 0)
  const why = `placed by client ${client}`
  let u = (placement(client) / 2 ** 32) * total
  for (const { account, verdict } of candidates) {
    if (u < verdict.weight) return { account, why }
    u -= verdict.weight
  }
  // Only reachable through floating-point rounding at the very top of the range.
  return { account: Arr.lastNonEmpty(candidates).account, why }
}

const highest = (candidates: Candidates): Assessed =>
  candidates.reduce((best, next) => (next.verdict.weight > best.verdict.weight ? next : best))

const choose = (
  config: JugglerConfig,
  all: ReadonlyArray<Assessed>,
  client: string | null,
): Choice | null => {
  const candidates = all.filter(({ verdict }) => verdict.weight > 0)
  if (!Arr.isReadonlyArrayNonEmpty(candidates)) return null

  const pinned = client === null ? undefined : config.pins[client]
  const pin = candidates.find(({ account }) => account.name === pinned)
  if (pin !== undefined) return { account: pin.account, why: `pinned for ${client}` }

  if (config.strategy === "ordered") {
    return { account: Arr.headNonEmpty(candidates).account, why: "first open account in order" }
  }
  if (client !== null) return place(candidates, client)
  return { account: highest(candidates).account, why: "highest share" }
}

interface Attempt {
  readonly provider: Provider
  readonly model: string | null
  readonly family: string | null
  readonly verdicts: ReadonlyArray<Verdict>
  readonly choice: Choice | null
  readonly problem: string
}

// A family no rule or window is known for would skip every deny and model ceiling, so it is
// refused until the config names it in [models.<family>]. agy runs models of every provider.
const refusal = (
  input: RouteInput,
  model: string | null,
  family: string | null,
  provider: Provider,
): string | null => {
  if (model === null) return null
  if (family === null) return `${model} is not a model name`
  const owner = familyProviders.get(family)
  if (owner !== undefined && owner !== provider && provider !== "agy") {
    return `${model} does not run in ${providers[provider].product}`
  }
  if (Object.hasOwn(input.config.models, family)) {
    return input.config.models[family]?.deny === true ? `${family} is denied by config` : null
  }
  return knownFamilies.includes(family)
    ? null
    : `${family} is not a known model family; add [models.${family}] to route it`
}

const attempt = (
  input: RouteInput,
  client: string | null,
  model: string | null,
  provider: Provider,
): Attempt => {
  const family = model === null ? null : familyOf(model)
  const assessed = assess(input, family, provider)
  const refused = refusal(input, model, family, provider)
  return {
    provider,
    model,
    family,
    verdicts: assessed.map(({ verdict }) => verdict),
    choice: refused === null ? choose(input.config, assessed, client) : null,
    problem: refused ?? `no account is open for ${family ?? "any model"}`,
  }
}

const decision = (tried: Attempt, choice: Choice, fellBack: boolean, why: string): Decision =>
  new Decision({
    account: choice.account.name,
    provider: tried.provider,
    dir: choice.account.dir,
    model: tried.model,
    family: tried.family,
    fellBack,
    why,
    verdicts: tried.verdicts,
  })

// The fallback model is tried only when its provider is the request's, since the caller has already
// chosen which CLI to start.
export const resolve = (input: RouteInput, request: RouteRequest): Result.Result<Decision, NoRoute> => {
  const provider = request.provider ?? providerOf(request.model)
  const first = attempt(input, request.client, request.model, provider)
  if (first.choice !== null) return Result.succeed(decision(first, first.choice, false, first.choice.why))

  const fallback = input.config.fallbackModel
  if (fallback === null || familyOf(fallback) === first.family || providerOf(fallback) !== provider) {
    return Result.fail(
      new NoRoute({ model: request.model, message: first.problem, verdicts: first.verdicts }),
    )
  }

  const second = attempt(input, request.client, fallback, provider)
  if (second.choice !== null) {
    const why = `${first.problem}; fell back to ${fallback}, ${second.choice.why}`
    return Result.succeed(decision(second, second.choice, true, why))
  }
  return Result.fail(
    new NoRoute({
      model: request.model,
      message: `${first.problem}, and for the fallback ${fallback}: ${second.problem}`,
      verdicts: second.verdicts,
    }),
  )
}
