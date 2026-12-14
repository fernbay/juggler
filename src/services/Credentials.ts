import { createHash } from "node:crypto"
import { userInfo } from "node:os"
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  type PlatformError,
  Predicate,
  type Redacted,
  Schema,
} from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type Account, DEFAULT_DIR } from "#domain/Domain.ts"
import { CredentialsError } from "#domain/Errors.ts"
import { providers } from "#domain/Provider.ts"
import { Paths } from "#services/Paths.ts"
import { accountDir } from "#services/ConfigFile.ts"

export interface OAuthToken {
  readonly accessToken: Redacted.Redacted
  readonly expiresAt: number | null
  readonly refreshExpiresAt: number | null
  readonly subscription: string | null
}

export const SIGN_IN_WARN_WITHIN = 5 * 24 * 3_600_000

// An access token past its expiry is refused by the endpoint, but Claude Code refreshes it at the
// next session as long as the sign-in (the refresh token) is still valid, so it is no reason to log in.
export const refreshable = (token: OAuthToken, now: number): boolean =>
  token.expiresAt !== null &&
  token.expiresAt <= now &&
  (token.refreshExpiresAt === null || token.refreshExpiresAt > now)

const KEYCHAIN_SERVICE = "Claude Code-credentials"
const KEYCHAIN_FALLBACK_USER = "claude-code-user"
// security waits without limit while macOS shows an access prompt, which nobody may be there to answer.
const KEYCHAIN_TIMEOUT = "5 seconds"

const CredentialsFile = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.Struct({
      accessToken: Schema.RedactedFromValue(Schema.NonEmptyString),
      expiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
      refreshTokenExpiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
      subscriptionType: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  }),
)
const decodeCredentials = Schema.decodeUnknownEffect(CredentialsFile)

const shellWord = (word: string) => (/^[\w./-]+$/.test(word) ? word : `'${word}'`)

const isDefault = (account: Account) => account.dir === DEFAULT_DIR
const fail = (account: Account, reason: CredentialsError["reason"], message: string) =>
  new CredentialsError({ account: account.name, reason, message })

export class Credentials extends Context.Service<
  Credentials,
  {
    readonly read: (account: Account) => Effect.Effect<OAuthToken, CredentialsError>
    readonly exists: (account: Account) => Effect.Effect<boolean>
  }
>()("juggler/Credentials") {
  static readonly layerFor = (platform: NodeJS.Platform) =>
    Layer.effect(
      Credentials,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const paths = yield* Paths
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const fileOf = (account: Account) => {
          return path.join(accountDir(account, { path, home: paths.home }), providers[account.provider].login)
        }

        const keychainUser = yield* Config.option(Config.String("USER")).pipe(
          Effect.map(Option.filter((user) => user !== "")),
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () => Effect.try(() => userInfo().username),
            }),
          ),
          Effect.map((user) => (/^[a-zA-Z0-9._-]+$/.test(user) ? user : KEYCHAIN_FALLBACK_USER)),
          Effect.orElseSucceed(() => KEYCHAIN_FALLBACK_USER),
        )
        // Claude Code names the entry of a custom config directory after the first 8 hex digits of the
        // SHA-256 of CLAUDE_CONFIG_DIR, NFC-normalised and otherwise exactly as set. juggler sets it to
        // account.dir unchanged and removes CLAUDE_SECURESTORAGE_CONFIG_DIR, which would replace it.
        const keychainArgs = (account: Account) => [
          "find-generic-password",
          "-a",
          keychainUser,
          "-s",
          isDefault(account)
            ? KEYCHAIN_SERVICE
            : `${KEYCHAIN_SERVICE}-${createHash("sha256").update(account.dir.normalize("NFC")).digest("hex").slice(0, 8)}`,
        ]

        const fromKeychain = (account: Account) =>
          spawner.string(ChildProcess.make("security", [...keychainArgs(account), "-w"])).pipe(
            Effect.mapError(() => fail(account, "keychain", "could not run security to read the Keychain")),
            Effect.timeoutOrElse({
              duration: KEYCHAIN_TIMEOUT,
              orElse: () => {
                const command = ["security", ...keychainArgs(account), "-w"].map(shellWord).join(" ")
                return Effect.fail(
                  fail(
                    account,
                    "keychain",
                    `the Keychain did not answer within ${KEYCHAIN_TIMEOUT}; allow access once by running ${command} > /dev/null in a terminal and choosing Always Allow`,
                  ),
                )
              },
            }),
            Effect.filterOrFail(
              (text) => text.trim() !== "",
              () =>
                fail(
                  account,
                  "missing",
                  `no login: ${fileOf(account)} not found, and none in the macOS Keychain`,
                ),
            ),
          )

        const missingFile = (account: Account) =>
          platform === "darwin" && account.provider === "claude"
            ? fromKeychain(account)
            : Effect.fail(fail(account, "missing", `no login: ${fileOf(account)} not found`))

        const readText = (account: Account) =>
          fs.readFileString(fileOf(account)).pipe(
            Effect.catch((error: PlatformError.PlatformError) =>
              Predicate.isTagged(error.reason, "NotFound")
                ? missingFile(account)
                : Effect.fail(fail(account, "unreadable", `cannot read ${fileOf(account)}`)),
            ),
            Effect.flatMap((text) => (text.trim() === "" ? missingFile(account) : Effect.succeed(text))),
          )

        // Only Claude logins are read: codex and agy read their own when juggler asks them for usage.
        const read = Effect.fn("Credentials.read")(function* (account: Account) {
          if (account.provider !== "claude") {
            return yield* fail(
              account,
              "missing",
              `juggler does not read ${providers[account.provider].product} logins`,
            )
          }
          const text = yield* readText(account)
          // The decode issue is dropped on purpose: its text can quote the file, token included.
          const { claudeAiOauth: oauth } = yield* decodeCredentials(text).pipe(
            Effect.mapError(() =>
              fail(account, "malformed", "the stored login is not in the expected format"),
            ),
          )
          return {
            accessToken: oauth.accessToken,
            expiresAt: oauth.expiresAt ?? null,
            refreshExpiresAt: oauth.refreshTokenExpiresAt ?? null,
            subscription: oauth.subscriptionType ?? null,
          }
        })

        const inKeychain = (account: Account) =>
          spawner.exitCode(ChildProcess.make("security", keychainArgs(account))).pipe(
            Effect.map((code) => code === 0),
            Effect.orElseSucceed(() => false),
            // A lookup that blocks counts as present, so the read reports the prompt instead of no login.
            Effect.timeoutOrElse({ duration: KEYCHAIN_TIMEOUT, orElse: () => Effect.succeed(true) }),
          )

        const exists = Effect.fn("Credentials.exists")(function* (account: Account) {
          const info = yield* Effect.option(fs.stat(fileOf(account)))
          if (Option.isSome(info) && info.value.type === "File" && info.value.size > 0n) return true
          return platform === "darwin" && account.provider === "claude" ? yield* inKeychain(account) : false
        })

        return Credentials.of({ read, exists })
      }),
    )

  static readonly layer = Credentials.layerFor(process.platform)
}
