import { DateTime, Effect, Schema, SchemaTransformation } from "effect"
import { Provider } from "#domain/Provider.ts"

// The default account leaves CLAUDE_CONFIG_DIR unset. Setting it to ~/.claude is not equivalent:
// Claude Code then reads .claude.json from inside that directory instead of from ~.
export const DEFAULT_DIR = "default"

export const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))
// Epoch milliseconds in memory, an ISO 8601 UTC string in every file and in machine output.
export const EpochMillis = Schema.DateTimeUtcFromString.pipe(
  Schema.encodeTo(Schema.String.annotate({ format: "date-time" })),
  Schema.decodeTo(
    Schema.Finite,
    SchemaTransformation.transform({ decode: DateTime.toEpochMillis, encode: DateTime.makeUnsafe }),
  ),
)
export const AccountName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/))
export const isAccountName = Schema.is(AccountName)

export const Strategy = Schema.Literals(["balance", "ordered"])
export type Strategy = typeof Strategy.Type

export class Ceilings extends Schema.Class<Ceilings>("juggler/Ceilings")({
  session: Percent,
  weekly: Percent,
  model: Percent,
  slowSession: Percent,
}) {
  static readonly defaults = new Ceilings({ session: 95, weekly: 100, model: 95, slowSession: 80 })
}

export class Account extends Schema.Class<Account>("juggler/Account")({
  name: AccountName,
  provider: Provider.pipe(Schema.withConstructorDefault(Effect.succeed("claude" as const))),
  dir: Schema.String,
  weight: Schema.Number.check(Schema.isGreaterThan(0)),
  enabled: Schema.Boolean,
  ceilings: Ceilings,
}) {}

// The command juggler runs for each provider: to read usage (codex, agy) and when run is given none.
export const Commands = Schema.Struct({ claude: Schema.String, codex: Schema.String, agy: Schema.String })
export type Commands = typeof Commands.Type
export const defaultCommands: Commands = { claude: "claude", codex: "codex", agy: "agy" }

export class ModelRule extends Schema.Class<ModelRule>("juggler/ModelRule")({
  maxPct: Schema.NullOr(Percent),
  deny: Schema.Boolean,
}) {}

export class JugglerConfig extends Schema.Class<JugglerConfig>("juggler/JugglerConfig")({
  path: Schema.String,
  accounts: Schema.Array(Account),
  strategy: Strategy,
  fallbackModel: Schema.NullOr(Schema.String),
  pins: Schema.Record(Schema.String, Schema.String),
  models: Schema.Record(Schema.String, ModelRule),
  defaults: Ceilings,
  interval: Schema.Int.check(Schema.isGreaterThanOrEqualTo(30)),
  staleAfter: Schema.Int,
  keepalive: Schema.Struct({ enabled: Schema.Boolean, model: Schema.String, claude: Schema.String }),
  commands: Commands.pipe(Schema.withConstructorDefault(Effect.succeed(defaultCommands))),
  alerts: Schema.Struct({ nearFullPct: Percent, command: Schema.NullOr(Schema.String) }),
}) {}

export class UsageWindow extends Schema.Class<UsageWindow>("juggler/UsageWindow")({
  pct: Schema.Number,
  resetsAt: Schema.NullOr(EpochMillis),
}) {}

export class Usage extends Schema.TaggedClass<Usage>()("Usage", {
  at: EpochMillis,
  session: Schema.NullOr(UsageWindow),
  weekly: Schema.NullOr(UsageWindow),
  models: Schema.Record(Schema.String, UsageWindow),
  // A family's own 5-hour window, for a provider that meters families separately (agy).
  sessions: Schema.optionalKey(Schema.Record(Schema.String, UsageWindow)),
  locked: Schema.Boolean,
}) {}

export const ProbeFailureReason = Schema.Literals([
  "no_credentials",
  "signed_out",
  "unauthorized",
  "http_error",
  "network",
  "bad_response",
  "unavailable",
])
export type ProbeFailureReason = typeof ProbeFailureReason.Type

export class ProbeFailed extends Schema.TaggedClass<ProbeFailed>()("ProbeFailed", {
  at: EpochMillis,
  reason: ProbeFailureReason,
  detail: Schema.String,
}) {}

export const Reading = Schema.Union([Usage, ProbeFailed])
export type Reading = typeof Reading.Type

export class Marker extends Schema.Class<Marker>("juggler/Marker")({
  account: Schema.String,
  family: Schema.NullOr(Schema.String),
  setAt: EpochMillis,
  until: EpochMillis,
  statedReset: Schema.NullOr(EpochMillis),
  reason: Schema.String,
}) {}

export class KeepaliveAttempt extends Schema.Class<KeepaliveAttempt>("juggler/KeepaliveAttempt")({
  at: EpochMillis,
  expiresAtBefore: Schema.NullOr(EpochMillis),
}) {}

export class StateFile extends Schema.Class<StateFile>("juggler/StateFile")({
  version: Schema.Literal(1),
  tickedAt: Schema.NullOr(EpochMillis),
  readings: Schema.Record(Schema.String, Reading),
  keepalive: Schema.Record(Schema.String, KeepaliveAttempt),
  alerted: Schema.Record(Schema.String, EpochMillis),
  // The last good reading of an account whose current reading is a failure.
  lastUsage: Schema.optionalKey(Schema.Record(Schema.String, Usage)),
}) {
  static readonly empty = new StateFile({
    version: 1,
    tickedAt: null,
    readings: {},
    keepalive: {},
    alerted: {},
  })
}

export const EventLevel = Schema.Literals(["info", "warn", "alert"])
export type EventLevel = typeof EventLevel.Type

export class JugglerEvent extends Schema.Class<JugglerEvent>("juggler/JugglerEvent")({
  at: EpochMillis,
  level: EventLevel,
  account: Schema.NullOr(Schema.String),
  message: Schema.String,
}) {}

export class SessionRecord extends Schema.Class<SessionRecord>("juggler/SessionRecord")({
  at: EpochMillis,
  account: Schema.String,
  client: Schema.String,
  model: Schema.NullOr(Schema.String),
  seconds: Schema.Number,
  exitCode: Schema.Int,
}) {}

export class Verdict extends Schema.Class<Verdict>("juggler/Verdict")({
  account: Schema.String,
  weight: Schema.Number,
  open: Schema.Boolean,
  unknown: Schema.Boolean,
  why: Schema.String,
}) {}

export class Decision extends Schema.Class<Decision>("juggler/Decision")({
  account: Schema.String,
  provider: Provider,
  dir: Schema.String,
  model: Schema.NullOr(Schema.String),
  family: Schema.NullOr(Schema.String),
  fellBack: Schema.Boolean,
  why: Schema.String,
  verdicts: Schema.Array(Verdict),
}) {}
