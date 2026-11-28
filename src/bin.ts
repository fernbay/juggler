import { NodeHttpClient, NodeRuntime, NodeServices } from "@effect/platform-node"
import { Effect, Layer } from "effect"
import { main } from "#cli/Cli.ts"

// Building the undici client layer imports undici, which every command would pay for at start;
// the node:http client costs nothing until a request is made.
main.pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeHttpClient.layerNodeHttp)),
  NodeRuntime.runMain({ disableErrorReporting: true }),
)
