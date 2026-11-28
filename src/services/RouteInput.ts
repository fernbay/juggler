import { Clock, Effect } from "effect"
import type { RouteInput } from "#routing/Router.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { StateStore } from "#services/StateStore.ts"

export const routeInput = Effect.gen(function* () {
  const config = yield* (yield* ConfigStore).load
  const store = yield* StateStore
  const credentials = yield* Credentials
  const state = yield* store.read
  const markers = yield* store.markers
  const now = yield* Clock.currentTimeMillis
  const withCredentials = yield* Effect.filter(config.accounts, (account) => credentials.exists(account))
  return {
    config,
    state,
    markers,
    now,
    withCredentials: new Set(withCredentials.map((account) => account.name)),
  } satisfies RouteInput
}).pipe(Effect.withSpan("routeInput"))
