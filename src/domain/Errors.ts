import { Schema } from "effect"
import { Verdict } from "#domain/Domain.ts"

export class ConfigError extends Schema.TaggedError<ConfigError>()("ConfigError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export class CredentialsError extends Schema.TaggedError<CredentialsError>()("CredentialsError", {
  account: Schema.String,
  reason: Schema.Literals(["missing", "unreadable", "malformed", "keychain"]),
  message: Schema.String,
}) {}

export class StateError extends Schema.TaggedError<StateError>()("StateError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class NoRoute extends Schema.TaggedError<NoRoute>()("NoRoute", {
  model: Schema.NullOr(Schema.String),
  message: Schema.String,
  verdicts: Schema.Array(Verdict),
}) {}

export const isNoRoute = Schema.is(NoRoute)

export class LaunchError extends Schema.TaggedError<LaunchError>()("LaunchError", {
  command: Schema.String,
  message: Schema.String,
}) {}

export class DaemonRunning extends Schema.TaggedError<DaemonRunning>()("DaemonRunning", {
  lockPath: Schema.String,
}) {}

export class InstallError extends Schema.TaggedError<InstallError>()("InstallError", {
  message: Schema.String,
}) {}
