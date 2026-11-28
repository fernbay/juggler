import { Layer } from "effect"
import { Command } from "effect/cli"
import * as Layers from "#cli/Layers.ts"
import * as McpServer from "#mcp/McpServer.ts"

export const mcp = Command.make("mcp", {}, () => Layer.launch(McpServer.layer)).pipe(
  Command.withShortDescription("Stdio MCP server with read-only tools"),
  Command.withDescription(
    "Serve the read-only MCP tools juggler_status, juggler_pick and juggler_events over stdio.",
  ),
  Command.provide(Layers.routing),
)
