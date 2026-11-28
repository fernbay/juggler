// "claude" is dropped only as a whole word, so model ids and display names ("claude-opus-5-5",
// "Claude Sonnet 4") reduce to their family while a name that merely starts with it does not.
const leadingClaude = /^claude(?![a-z])/
const firstWord = /[a-z]+/

export const knownFamilies: ReadonlyArray<string> = ["opus", "sonnet", "haiku", "fable"]

// Claude Code aliases that are not a family name, mapped to the family whose limits they may spend.
// opusplan runs opus while planning, and default can resolve to opus, so both keep opus's rules.
const aliases: ReadonlyMap<string, string> = new Map([
  ["best", "opus"],
  ["opusplan", "opus"],
  ["default", "opus"],
])

export const familyOf = (model: string): string | null => {
  const word = firstWord.exec(model.toLowerCase().replace(leadingClaude, ""))?.[0]
  return word === undefined ? null : (aliases.get(word) ?? word)
}
