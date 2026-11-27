/** MCP framing only. Host facts belong to the tool call, not to the server process. */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

export type Meta = Record<string, unknown>;
export type ToolSet = {
	tools(): Tool[];
	callTool(name: string, args: unknown, meta: Meta): Promise<CallToolResult>;
};
type ServerOptions = ToolSet & { name: string };

export function createToolServer(options: ServerOptions): Server {
	const server = new Server({ name: options.name, version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: options.tools() }));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) =>
		options.callTool(params.name, params.arguments, params._meta ?? {}));
	return server;
}

export async function runToolServer(options: ServerOptions): Promise<void> {
	await createToolServer(options).connect(new StdioServerTransport());
}
