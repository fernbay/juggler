import { Layer } from "effect"
import { Alerts } from "#services/Alerts.ts"
import { ConfigStore } from "#services/ConfigStore.ts"
import { Credentials } from "#services/Credentials.ts"
import { Daemon } from "#services/Daemon.ts"
import { Keepalive } from "#services/Keepalive.ts"
import { Launcher } from "#services/Launcher.ts"
import { Paths } from "#services/Paths.ts"
import { StateStore } from "#services/StateStore.ts"
import { UsageApi } from "#services/UsageApi.ts"

// Each command provides only the layers it uses, so a quick command such as statusline never
// builds an HTTP client.
export const config = ConfigStore.layer.pipe(Layer.provideMerge(Paths.layer))

export const state = Layer.mergeAll(ConfigStore.layer, StateStore.layer).pipe(Layer.provideMerge(Paths.layer))

export const routing = Credentials.layer.pipe(Layer.provideMerge(state))

const probing = UsageApi.layer.pipe(Layer.provideMerge(routing))

export const alerts = Alerts.layer.pipe(Layer.provideMerge(state))

export const launcher = Launcher.layer.pipe(Layer.provideMerge(probing))

export const daemon = Daemon.layer.pipe(
  Layer.provide(Keepalive.layer),
  Layer.provideMerge(Alerts.layer),
  Layer.provideMerge(probing),
)
