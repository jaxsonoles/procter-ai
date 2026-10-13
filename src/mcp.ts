/**
 * MCP server (stdio) exposing the knowledge-base tools, so Claude Code / Claude Desktop /
 * any MCP client can answer questions about your classes without an Anthropic API key here.
 *
 *   bun run mcp
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config } from "./config.ts";
import { openDb } from "./db/index.ts";
import { createEmbedder } from "./rag/embed.ts";
import { type ToolContext, toolDefs } from "./tools.ts";

export async function startMcpServer() {
  const cfg = config();
  const ctx: ToolContext = { db: openDb(cfg.dbPath), embedder: createEmbedder(cfg) };
  const server = new McpServer({ name: "procter-ai", version: "0.1.0" });

  for (const [name, def] of Object.entries(toolDefs)) {
    server.registerTool(
      name,
      { description: def.description, inputSchema: def.input.shape, annotations: { readOnlyHint: true } },
      async (args: unknown) => {
        try {
          const text = await (def.run as (c: ToolContext, a: unknown) => string | Promise<string>)(ctx, args);
          return { content: [{ type: "text" as const, text }] };
        } catch (e) {
          return { content: [{ type: "text" as const, text: `Error: ${(e as Error).message}` }], isError: true };
        }
      },
    );
  }

  await server.connect(new StdioServerTransport());
}
