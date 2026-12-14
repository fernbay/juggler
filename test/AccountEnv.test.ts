import { describe, expect, it } from "@effect/vitest"
import { DEFAULT_DIR, Decision } from "#domain/Domain.ts"
import type { Provider } from "#domain/Provider.ts"
import { accountEnv, decisionEnv, withoutOverrides } from "#services/AccountEnv.ts"

const HOME = "/home/someone"

const decision = (dir: string, model: string | null, provider: Provider = "claude") =>
  new Decision({
    account: "work",
    provider,
    dir,
    model,
    family: null,
    fellBack: false,
    why: "test",
    verdicts: [],
  })

describe("AccountEnv", () => {
  it("removes every variable that would replace the account's login", () => {
    expect(withoutOverrides).toEqual({
      ANTHROPIC_API_KEY: undefined,
      ANTHROPIC_AUTH_TOKEN: undefined,
      ANTHROPIC_UNIX_SOCKET: undefined,
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR: undefined,
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN: undefined,
      CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: undefined,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: undefined,
    })
  })

  it("sets CLAUDE_CONFIG_DIR for a custom directory and removes it for the default account", () => {
    expect(accountEnv({ name: "work", provider: "claude", dir: "/x/.claude-work" }, HOME)).toMatchObject({
      CLAUDE_CONFIG_DIR: "/x/.claude-work",
      HOME,
      JUGGLER_ACCOUNT: "work",
    })
    const env = accountEnv({ name: "main", provider: "claude", dir: DEFAULT_DIR }, HOME)
    expect("CLAUDE_CONFIG_DIR" in env && env.CLAUDE_CONFIG_DIR === undefined).toBe(true)
  })

  it("points codex at CODEX_HOME and agy at HOME, and gives every session the real HOME", () => {
    expect(accountEnv({ name: "gpt", provider: "codex", dir: "/x/.codex-gpt" }, HOME)).toEqual({
      CODEX_HOME: "/x/.codex-gpt",
      HOME,
      JUGGLER_ACCOUNT: "gpt",
    })
    const codex = accountEnv({ name: "gpt", provider: "codex", dir: DEFAULT_DIR }, HOME)
    expect("CODEX_HOME" in codex && codex.CODEX_HOME === undefined).toBe(true)
    expect(accountEnv({ name: "g", provider: "agy", dir: "/x/.agy-g" }, HOME)).toEqual({
      HOME: "/x/.agy-g",
      JUGGLER_HOME: HOME,
      JUGGLER_ACCOUNT: "g",
    })
    expect(accountEnv({ name: "g", provider: "agy", dir: DEFAULT_DIR }, HOME)).toEqual({
      HOME,
      JUGGLER_HOME: HOME,
      JUGGLER_ACCOUNT: "g",
    })
  })

  it("adds ANTHROPIC_MODEL only when a Claude decision resolved a model", () => {
    expect(decisionEnv(decision("/x", "opus"), HOME).ANTHROPIC_MODEL).toBe("opus")
    expect("ANTHROPIC_MODEL" in decisionEnv(decision("/x", null), HOME)).toBe(false)
    expect("ANTHROPIC_MODEL" in decisionEnv(decision("/x", "gpt-6.3-astra", "codex"), HOME)).toBe(false)
  })
})
