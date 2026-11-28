import { assert } from "@effect/vitest"
import { Effect, Exit } from "effect"

export const TOKEN = "sk-ant-oat01-test-token-do-not-leak"

export const assertNoToken = (value: unknown) => {
  assert.notInclude(JSON.stringify(value), TOKEN)
  assert.notInclude(String(value), TOKEN)
}

export const failureMessage = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.toString() : "succeeded"

export const unused = () => Effect.die("unexpected child process")
