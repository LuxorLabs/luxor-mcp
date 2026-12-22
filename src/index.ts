#!/usr/bin/env node
/**
 * tenki-mcp — a Model Context Protocol server for Luxor Agent Cloud.
 *
 * Exposes Luxor's sandbox platform (disposable microVMs for AI agents) as MCP
 * tools, so any agent — Claude, Codex, Cursor — can create sandboxes, run code,
 * manage files/snapshots/volumes/templates/images, run git, and expose preview URLs.
 *
 * Transports:
 *   - stdio (default) — for local MCP clients (Claude Desktop, Cursor, Claude Code).
 *   - HTTP/SSE — set TENKI_MCP_TRANSPORT=http (+ PORT, default 3000) to host it.
 *
 * Tools live in self-registering modules under ./tools; the server factory is in
 * ./server.ts. Auth: set LUXOR_API_KEY (or LUXOR_AUTH_TOKEN) in the environment; TENKI_* is the legacy fallback.
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { settle, TenkiClient } from "./client.js";
import { createServer } from "./server.js";
import { startHttp } from "./http.js";
import { readEnv } from "./env.js";
import { extendKeepAlive } from "./keepAlive.js";
import { toolName } from "./toolNames.js";

// A missing credential is NOT fatal: exiting here is reported by MCP clients as
// an opaque "server failed to start" with stderr usually swallowed, leaving the
// user with no idea a token is needed. Instead the server boots with only
// tenki_auth_status registered (see createServer), so an agent can ask what is
// wrong and relay the fix.
const token = readEnv("AUTH_TOKEN", "API_KEY");
const oauthHttp = Boolean(readEnv("MCP_OAUTH_ISSUER"));
if (!token && !oauthHttp) {
	console.error(
		`tenki-mcp: no credential, starting in unauthenticated mode (only ${toolName("tenki_auth_status")} is available). ` +
			"Set LUXOR_API_KEY (lx_…) or LUXOR_AUTH_TOKEN (ory_st_…) in the server's env and restart " +
			"(TENKI_API_KEY / TENKI_AUTH_TOKEN still work as the legacy fallback), " +
			"e.g. claude mcp add luxor --env LUXOR_API_KEY=lx_… -- npx -y @luxorai/mcp",
	);
}
const baseUrl = readEnv("API_ENDPOINT", "API_URL") || undefined;
/** Positive integer from env, or undefined so the client keeps its own default. */
const envMs = (suffix: string): number | undefined => {
	const n = Number.parseInt(readEnv(suffix) ?? "", 10);
	return Number.isFinite(n) && n > 0 ? n : undefined;
};
const client = token
	? new TenkiClient(token, baseUrl, {
			timeoutMs: envMs("MCP_TIMEOUT_MS"),
			slowTimeoutMs: envMs("MCP_SLOW_TIMEOUT_MS"),
		})
	: null;

/** How long a stopping server waits for running calls, and then for throwaway sandboxes to be terminated. */
const DRAIN_MS = 20_000;
const CLEANUP_MS = 5_000;
const upTo = (ms: number, work: Promise<unknown>) => Promise.race([work, new Promise((r) => setTimeout(r, ms))]);

const turn = () => new Promise((r) => setImmediate(r));

async function main() {
	extendKeepAlive();
	if ((readEnv("MCP_TRANSPORT") || "stdio").toLowerCase() === "http") {
		const httpServer = startHttp(client, Number(process.env.PORT) || 3000);
		for (const sig of ["SIGINT", "SIGTERM"] as const) {
			process.once(sig, async () => {
				await upTo(DRAIN_MS, new Promise((r) => httpServer.close(r)));
				httpServer.closeAllConnections(); // aborts what is still running
				await upTo(CLEANUP_MS, settle());
				process.exit(0);
			});
		}
		return;
	}
	const running = new Set<Promise<unknown>>();
	const server = createServer(client, { running });
	const exit = async () => {
		await server.close(); // aborts what is still running
		await upTo(CLEANUP_MS, settle());
		process.exit(0);
	};
	// Requests can arrive right before the end of input, e.g. from a pipe, and still get their answers.
	const drain = async () => {
		await turn();
		while (running.size) {
			await Promise.allSettled(running);
			await turn();
		}
	};
	process.stdin.on("end", () => void upTo(DRAIN_MS, drain()).then(exit));
	for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, exit);
	const transport = new StdioServerTransport();
	await server.connect(transport);
	console.error("tenki-mcp running on stdio");
}

main().catch((err) => {
	console.error("tenki-mcp fatal:", err);
	process.exit(1);
});
