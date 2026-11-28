import { assert, describe, it } from "@effect/vitest"
import { familyOf } from "#domain/Model.ts"

describe("familyOf", () => {
  it.each([
    ["claude-opus-5-5", "opus"],
    ["claude-sonnet-4-5-20250929", "sonnet"],
    ["claude-3-5-sonnet-x", "sonnet"],
    ["claude-3-haiku-20240307", "haiku"],
    ["Claude Opus 4", "opus"],
    ["opus", "opus"],
    ["Sonnet", "sonnet"],
    ["opus[1m]", "opus"],
    ["claude_haiku", "haiku"],
    ["fable", "fable"],
    ["claude-fable-5-2", "fable"],
    ["opusplan", "opus"],
    ["opusplan[1m]", "opus"],
    ["best", "opus"],
    ["default", "opus"],
    ["constructor", "constructor"],
    ["claudette-1", "claudette"],
    ["claude", null],
    ["claude-4", null],
    ["", null],
    ["12", null],
  ] as const)("%s -> %s", (model, family) => {
    assert.strictEqual(familyOf(model), family)
  })
})
