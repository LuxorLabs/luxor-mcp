/**
 * MCP server factory shared by the stdio (index.ts) and HTTP (http.ts) transports.
 *
 * Tools are plain definitions (tool.ts, tools/*). exposure.ts decides what a
 * caller may see and call; dispatch.ts runs the calls. Creating a server only
 * wires those together, so the HTTP transport can afford one per request.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

import type { TenkiClient } from "./client.js";
import { callTool } from "./dispatch.js";
import { readEnv } from "./env.js";
import { type ExposureConfig, exposureFor, exposureFromEnv, parseFlag } from "./exposure.js";
import { instructionsFor } from "./instructions.js";

export const VERSION = "0.5.1";

export interface ServerOptions {
	/** Defaults to the environment's settings. */
	exposure?: ExposureConfig;
	caller?: string;
	/** Receives every tool call for as long as it runs. */
	running?: Set<Promise<unknown>>;
}

/**
 * Build an MCP server for `client`. A null client means no credential was
 * supplied: the server still starts, with only tenki_auth_status, because
 * clients report a refused start as an opaque failure.
 */
export function createServer(client: TenkiClient | null, options: ServerOptions = {}): McpServer {
	const exposure = exposureFor(options.exposure ?? exposureFromEnv(client !== null));
	// Unset is off; only a value that cannot be read falls back to on (exposureFromEnv warns about it).
	const audit = parseFlag(readEnv("MCP_AUDIT") ?? "") ?? true;
	const mcp = new McpServer(
		{ name: "tenki", title: "Luxor Agent Cloud", version: VERSION, websiteUrl: "https://luxor.ai" },
		{ capabilities: { tools: {} }, instructions: instructionsFor(exposure) },
	);
	mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: exposure.listed as Tool[] }));
	mcp.server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
		const call = callTool(request.params.name, request.params.arguments, extra, { client, exposure, audit, caller: options.caller });
		options.running?.add(call);
		return call.finally(() => options.running?.delete(call));
	});
	return mcp;
}
