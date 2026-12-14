import { describe, expect, it } from "@effect/vitest"
import { Result } from "effect"
import { ProbeFailed } from "#domain/Domain.ts"
import type { Provider } from "#domain/Provider.ts"
import { resolve, type RouteInput } from "#routing/Router.ts"
import { statusOf } from "#routing/Status.ts"
import { account, config, input, NOW, usage, window } from "#test/support/Router.ts"

const mixed = (extra: Parameters<typeof config>[0] = {}) =>
  config({
    accounts: [
      account("plan", { provider: "claude" }),
      account("chatgpt", { provider: "codex" }),
      account("gemini", { provider: "agy" }),
    ],
    ...extra,
  })

const route = (routeInput: RouteInput, model: string | null, provider: Provider | null = null) =>
  resolve(routeInput, { client: null, model, provider })

const routed = (routeInput: RouteInput, model: string | null, provider: Provider | null = null) => {
  const result = route(routeInput, model, provider)
  if (Result.isFailure(result)) throw new Error(`no route: ${result.failure.message}`)
  return result.success
}

const agyReading = (geminiWeekly: number, geminiSession = 0) =>
  usage({
    models: { gemini: window(geminiWeekly), opus: window(0) },
    sessions: { gemini: window(geminiSession, 2), opus: window(0, 2) },
  })

describe("resolve: providers", () => {
  it("routes a model to its family's provider, and no model to claude", () => {
    const routeInput = input({ config: mixed() })
    expect(routed(routeInput, "gpt-6.3-astra")).toMatchObject({ account: "chatgpt", provider: "codex" })
    expect(routed(routeInput, "gemini-4-neon-high")).toMatchObject({ account: "gemini", provider: "agy" })
    expect(routed(routeInput, "opus")).toMatchObject({ account: "plan", provider: "claude" })
    expect(routed(routeInput, null)).toMatchObject({ account: "plan", provider: "claude" })
  })

  it("lists only the requested provider's accounts when none is open", () => {
    const routeInput = input({ config: mixed(), readings: { chatgpt: usage({ weekly: window(100) }) } })
    const result = route(routeInput, "gpt-6.3-astra")
    expect(Result.isFailure(result) && result.failure.verdicts.map((v) => v.account)).toEqual(["chatgpt"])
  })

  it("takes an explicit provider over the model's family", () => {
    const routeInput = input({ config: mixed() })
    expect(routed(routeInput, "claude-opus-5-5-high", "agy")).toMatchObject({
      account: "gemini",
      provider: "agy",
      family: "opus",
    })
    expect(routed(routeInput, null, "codex")).toMatchObject({ account: "chatgpt", model: null })
  })

  it("refuses a model of another provider, except on agy, which runs them all", () => {
    const routeInput = input({ config: mixed() })
    const result = route(routeInput, "gpt-6.3-astra", "claude")
    expect(Result.isFailure(result) && result.failure.message).toBe(
      "gpt-6.3-astra does not run in Claude Code",
    )
    expect(Result.isFailure(route(routeInput, "opus", "codex"))).toBe(true)
    expect(routed(routeInput, "gpt-6.3-astra", "agy")).toMatchObject({ account: "gemini", family: "gpt" })
  })

  it("falls back only to a model of the same provider", () => {
    const routeInput = input({
      config: mixed({ fallbackModel: "opus" }),
      readings: { chatgpt: usage({ weekly: window(100) }) },
    })
    const result = route(routeInput, "gpt-6.3-astra")
    expect(Result.isFailure(result) && result.failure.message).toBe("no account is open for gpt")
  })

  it("closes an account whose CLI cannot start", () => {
    const routeInput = input({
      config: mixed(),
      readings: {
        chatgpt: new ProbeFailed({ at: NOW, reason: "unavailable", detail: "could not start codex" }),
      },
    })
    const result = route(routeInput, "gpt-6.3-astra")
    expect(Result.isFailure(result) && result.failure.verdicts[0]?.why).toBe("could not start codex")
  })
})

describe("verdicts: providers that meter families apart", () => {
  it("judges an agy session with no model by its default family", () => {
    const routeInput = input({ config: mixed(), readings: { gemini: agyReading(99) } })
    expect(Result.isFailure(route(routeInput, null, "agy"))).toBe(true)
    expect(routed(routeInput, "claude-opus-5-5-high", "agy")).toMatchObject({ account: "gemini" })
  })

  it("closes one family on its own 5-hour window and leaves the others open", () => {
    const routeInput = input({ config: mixed(), readings: { gemini: agyReading(10, 96) } })
    const result = route(routeInput, "gemini-4-neon-high")
    expect(Result.isFailure(result) && result.failure.verdicts[0]?.why).toBe(
      "gemini 5-hour at 96% (ceiling 95%)",
    )
    expect(routed(routeInput, "claude-opus-5-5-high", "agy")).toMatchObject({ account: "gemini" })
  })

  it("halves a family's share in a busy 5-hour window", () => {
    const routeInput = input({ config: mixed(), readings: { gemini: agyReading(0, 85) } })
    expect(routed(routeInput, "gemini-4-neon-high").verdicts[0]?.why).toMatch(/halved: 5-hour at 85%/)
  })
})

describe("statusOf: providers", () => {
  it("gives each provider's accounts shares that add up to 100", () => {
    const status = statusOf(input({ config: mixed() }))
    expect(status.accounts.map((a) => [a.name, a.provider, a.share])).toEqual([
      ["plan", "claude", 100],
      ["chatgpt", "codex", 100],
      ["gemini", "agy", 100],
    ])
  })
})
