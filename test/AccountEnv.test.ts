import { describe, expect, it } from "@effect/vitest"
import { DEFAULT_DIR, Decision } from "#domain/Domain.ts"
import { accountEnv, decisionEnv, withoutOverrides } from "#services/AccountEnv.ts"

const decision = (dir: string, model: string | null) =>
  new Decision({ account: "work", dir, model, family: null, fellBack: false, why: "test", verdicts: [] })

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
    expect(accountEnv({ name: "work", dir: "/x/.claude-work" })).toMatchObject({
      CLAUDE_CONFIG_DIR: "/x/.claude-work",
      JUGGLER_ACCOUNT: "work",
    })
    const env = accountEnv({ name: "main", dir: DEFAULT_DIR })
    expect("CLAUDE_CONFIG_DIR" in env && env.CLAUDE_CONFIG_DIR === undefined).toBe(true)
  })

  it("adds ANTHROPIC_MODEL only when the decision resolved a model", () => {
    expect(decisionEnv(decision("/x", "opus")).ANTHROPIC_MODEL).toBe("opus")
    expect("ANTHROPIC_MODEL" in decisionEnv(decision("/x", null))).toBe(false)
  })
})
