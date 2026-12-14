import { Schema } from "effect"

export const Provider = Schema.Literals(["claude", "codex", "agy"])
export type Provider = typeof Provider.Type

export interface ProviderInfo {
  readonly product: string
  // The default account's directory, relative to HOME.
  readonly home: string
  // Other accounts' directories default to ~/<prefix><name>.
  readonly prefix: string
  // The variable that points the CLI at an account's directory.
  readonly dirVar: string
  // The file in the account's directory that holds the login.
  readonly login: string
  // The family a session that names no model runs, when the provider meters families separately.
  readonly defaultFamily: string | null
}

// agy keeps its login under $HOME/.gemini and has no variable of its own, so an agy account's
// directory is the HOME its sessions run with.
export const providers: Readonly<Record<Provider, ProviderInfo>> = {
  claude: {
    product: "Claude Code",
    home: ".claude",
    prefix: ".claude-",
    dirVar: "CLAUDE_CONFIG_DIR",
    login: ".credentials.json",
    defaultFamily: null,
  },
  codex: {
    product: "Codex",
    home: ".codex",
    prefix: ".codex-",
    dirVar: "CODEX_HOME",
    login: "auth.json",
    defaultFamily: null,
  },
  agy: {
    product: "Antigravity",
    home: "",
    prefix: ".agy-",
    dirVar: "HOME",
    login: ".gemini/antigravity-cli/antigravity-oauth-token",
    defaultFamily: "gemini",
  },
}
