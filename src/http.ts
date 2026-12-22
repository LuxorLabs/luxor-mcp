/**
 * Streamable HTTP transport. Stateless: every request carries its own
 * credential and builds its own server, so a restart or a second replica never
 * breaks a client. An `mcp-session-id` is still issued and accepted, but only
 * to match a cancellation to the call it cancels.
 *
 * Enable with LUXOR_MCP_TRANSPORT=http. Config: PORT, LUXOR_MCP_HTTP_HOST
 * (default 127.0.0.1), LUXOR_MCP_HTTP_TOKEN (static bearer), LUXOR_MCP_ALLOWED_HOSTS,
 * or the OAuth settings in oauth.ts.
 *
 * Per request, `?toolsets=core,git` picks tools and `?read_only=true` drops
 * everything that changes state. Both can only narrow what the operator set.
 */
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { ClientCache, TenkiClient } from "./client.js";
import {
	IdentityUnavailable,
	OAuthResourceRoutes,
	OAuthTokenVerifier,
	type DelegatedAuthorization,
	authorizationBinding,
	bearerToken,
	loadOAuthConfig,
	metadataUrlForHost,
} from "./oauth.js";
import { readEnv } from "./env.js";
import { ConfigError, type ExposureConfig, exposureFromEnv, narrow, parseFlag, parseToolsets } from "./exposure.js";
import { createServer } from "./server.js";

const MAX_BODY_BYTES = 1 << 20; // 1 MiB — reject larger POST bodies (memory-DoS guard)
const MAX_IN_FLIGHT = 512; // bounds memory held by running requests
const MAX_IN_FLIGHT_PER_USER = 32; // so one hosted user cannot take every slot
const BODY_TIMEOUT_MS = 15_000; // a request holds its slot while its body arrives
const MAX_CALLERS = 1_000; // callers whose looked-up sandbox endpoints are kept

class BodyTooLarge extends Error {
	constructor() {
		super(`Request body exceeds the ${MAX_BODY_BYTES}-byte limit.`);
		this.name = "BodyTooLarge";
	}
}
class BadJson extends Error {}

/**
 * Read a JSON request body with a hard size cap (never throws un-typed).
 * Rejects early on an oversized Content-Length, and independently enforces the
 * cap while streaming, so a lying or absent Content-Length can't slip past the
 * byte counter. Listeners are always removed on the first settle.
 */
function readJson(req: http.IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const declared = Number(req.headers["content-length"]);
		if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
			req.resume(); // drain so the socket can close cleanly
			reject(new BodyTooLarge());
			return;
		}

		let size = 0;
		const chunks: Buffer[] = [];
		let settled = false;
		const cleanup = () => {
			req.off("data", onData);
			req.off("end", onEnd);
			req.off("error", onError);
			req.off("close", onClose);
		};
		const onData = (c: Buffer) => {
			if (settled) return;
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				settled = true;
				cleanup();
				req.resume();
				reject(new BodyTooLarge());
				return;
			}
			chunks.push(c);
		};
		const onEnd = () => {
			if (settled) return;
			settled = true;
			cleanup();
			const s = Buffer.concat(chunks).toString("utf8");
			if (!s) return resolve(undefined);
			try {
				resolve(JSON.parse(s));
			} catch {
				reject(new BadJson());
			}
		};
		const onError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		const onClose = () => onError(new Error("connection closed"));

		req.on("data", onData);
		req.on("end", onEnd);
		req.on("error", onError);
		req.on("close", onClose);
	});
}

/** Constant-time bearer-token check. No token configured → gate is open (loopback-only enforced at bind). */
function authOk(header: string | undefined, expected: string): boolean {
	if (!expected) return true;
	const m = /^Bearer (.+)$/.exec(header ?? "");
	if (!m) return false;
	const a = Buffer.from(m[1]);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Host:port values the DNS-rebinding guard accepts: the configured host plus the
 * loopback aliases, at BOTH the configured port and the port actually bound (so
 * an ephemeral `port: 0` bind still accepts its own address). Anything else —
 * e.g. a rebound attacker domain — is rejected by the transport.
 */
function allowedHostsFor(server: http.Server, host: string, port: number, publicUrls: string[] = []): string[] {
	const addr = server.address();
	const bound = addr && typeof addr === "object" ? addr.port : port;
	const ports = Array.from(new Set([port, bound]));
	const hosts = Array.from(new Set([host, "127.0.0.1", "localhost", "[::1]", "::1"]));
	const configured = (readEnv("MCP_ALLOWED_HOSTS") || "")
		.split(",")
		.map((value) => value.trim())
		.filter(Boolean);
	for (const publicUrl of publicUrls) {
		if (!URL.canParse(publicUrl)) continue;
		const url = new URL(publicUrl);
		configured.push(url.host, url.hostname);
	}
	return Array.from(new Set([...hosts.flatMap((h) => ports.map((p) => `${h}:${p}`)), ...configured]));
}

function oauthUnauthorized(res: http.ServerResponse, metadataUrl: string, scope: string): void {
	res
		.writeHead(401, {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
			"WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}", scope="${scope}"`,
		})
		.end(JSON.stringify({ error: "unauthorized" }));
}

function rpcError(res: http.ServerResponse, status: number, code: number, message: string, headers: http.OutgoingHttpHeaders = {}): void {
	res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

/**
 * Tool selection from the endpoint URL. An unrecognised value or a misspelt
 * `read_only` is refused: ignoring it would silently leave the connection
 * writable.
 */
export function exposureFromUrl(params: URLSearchParams, base: ExposureConfig): ExposureConfig {
	let toolsets: ReturnType<typeof parseToolsets> | undefined;
	let readOnly: boolean | undefined;
	for (const [key, value] of params) {
		const name = key.toLowerCase().replace(/[-_]/g, "");
		if (name === "toolsets") toolsets = parseToolsets(value);
		else if (name === "readonly") {
			const flag = parseFlag(value || "true");
			if (flag === undefined) throw new ConfigError(`${key}=${JSON.stringify(value.slice(0, 40))} is not true or false`);
			readOnly = readOnly || flag;
		} else if (/read|tool|write/.test(name)) {
			throw new ConfigError(`unknown URL parameter ${JSON.stringify(key.slice(0, 40))}; use toolsets or read_only`);
		}
	}
	const config = narrow(base, { toolsets, readOnly });
	if (config.toolsets && !config.toolsets.length) throw new ConfigError("none of the requested toolsets is available on this server");
	return config;
}

/** Calls in flight, so that a cancellation arriving on its own request reaches the right one. */
class InFlight {
	private readonly calls = new Map<string, () => void>();
	private readonly perUser = new Map<string, number>();
	total = 0;

	/** Take n slots; false when the user, or the server, is at its limit. */
	enter(user: string, n: number, limit: number): boolean {
		const held = this.perUser.get(user) ?? 0;
		if (this.total + n > MAX_IN_FLIGHT || held + n > limit) return false;
		this.total += n;
		this.perUser.set(user, held + n);
		return true;
	}
	leave(user: string, n: number): void {
		this.total -= n;
		const held = (this.perUser.get(user) ?? n) - n;
		if (held > 0) this.perUser.set(user, held);
		else this.perUser.delete(user);
	}

	private static key = (caller: string, session: string, id: unknown) => JSON.stringify([caller, session, id]);
	track(caller: string, session: string, ids: unknown[], cancel: () => void): () => void {
		const keys = ids.map((id) => InFlight.key(caller, session, id));
		for (const k of keys) this.calls.set(k, cancel);
		return () => {
			for (const k of keys) if (this.calls.get(k) === cancel) this.calls.delete(k);
		};
	}
	cancel(caller: string, session: string, id: unknown): void {
		this.calls.get(InFlight.key(caller, session, id))?.();
	}
}

/** What was learnt for each hosted caller, least recently used dropped first. Holds no login credentials. */
class CallerCaches {
	private readonly caches = new Map<string, ClientCache>();
	get(binding: string): ClientCache {
		const cache = this.caches.get(binding) ?? new ClientCache();
		this.caches.delete(binding);
		this.caches.set(binding, cache);
		if (this.caches.size > MAX_CALLERS) this.caches.delete(this.caches.keys().next().value!);
		return cache;
	}
}

type RpcMessage = { method?: unknown; id?: unknown; params?: { requestId?: unknown } };

export function startHttp(client: TenkiClient | null, port: number): http.Server {
	const host = readEnv("MCP_HTTP_HOST") || "127.0.0.1";
	const httpToken = readEnv("MCP_HTTP_TOKEN") || "";
	const isLoopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
	const oauthConfig = loadOAuthConfig();
	const oauthVerifier = oauthConfig ? new OAuthTokenVerifier(oauthConfig) : null;
	const oauthRoutes = oauthConfig ? new OAuthResourceRoutes(oauthConfig) : null;
	const baseExposure = exposureFromEnv(client !== null || oauthConfig !== null);

	// Refuse to expose an unauthenticated capability to the network.
	if (!isLoopback && !httpToken && !oauthConfig) {
		console.error(
			"tenki-mcp: refusing to bind HTTP to a non-loopback host without LUXOR_MCP_HTTP_TOKEN " +
				"or OAuth configuration (the /mcp endpoint would be unauthenticated and can spend credits / run code).",
		);
		process.exit(1);
	}

	const inFlight = new InFlight();
	const callerCaches = new CallerCaches();
	let allowedHosts: string[] | undefined;

	const httpServer = http.createServer(async (req, res) => {
		try {
			const url = new URL(req.url || "/", "http://localhost");
			if (oauthRoutes && (await oauthRoutes.handle(req, res, url))) return;
			if (url.pathname !== "/mcp") {
				res.writeHead(404, { "Content-Type": "text/plain" }).end("not found — MCP endpoint is /mcp");
				return;
			}

			let delegated: DelegatedAuthorization | null = null;
			let accessToken = "";
			if (oauthConfig && oauthVerifier) {
				accessToken = bearerToken(req.headers["authorization"]) ?? "";
				try {
					delegated = accessToken ? await oauthVerifier.verify(accessToken) : null;
				} catch (e) {
					if (!(e instanceof IdentityUnavailable)) throw e;
					// Not a 401: that would send a client with a valid login through a new one.
					console.error(`luxor-mcp: ${e.message}`);
					rpcError(res, 503, -32000, "Login could not be checked right now; try again shortly.", { "Retry-After": "2", "Cache-Control": "no-store" });
					return;
				}
				if (!delegated) {
					oauthUnauthorized(res, metadataUrlForHost(oauthConfig, req.headers.host), oauthConfig.scope);
					return;
				}
			} else if (!authOk(req.headers["authorization"], httpToken)) {
				res.writeHead(401, { "Content-Type": "text/plain" }).end("unauthorized");
				return;
			}

			// There is no server-initiated stream to open and no session to end.
			if (req.method === "DELETE") {
				res.writeHead(200).end();
				return;
			}
			if (req.method !== "POST") {
				res.writeHead(405, { "Content-Type": "text/plain", Allow: "POST, DELETE" }).end("method not allowed");
				return;
			}

			let exposure: ExposureConfig;
			try {
				exposure = exposureFromUrl(url.searchParams, baseExposure);
			} catch (e) {
				if (!(e instanceof ConfigError)) throw e;
				rpcError(res, 400, -32602, e.message);
				return;
			}

			const binding = delegated ? authorizationBinding(delegated) : "";
			// Counted by user: one user may hold logins from many clients.
			const user = delegated?.subject ?? "";
			const limit = delegated ? MAX_IN_FLIGHT_PER_USER : MAX_IN_FLIGHT;
			const busy = () => {
				req.resume();
				rpcError(res, 429, -32000, "Too many requests at once; wait for earlier ones to finish.", { "Retry-After": "1" });
			};
			// The client can be gone by now, and then no later event would give its slot back.
			if (req.destroyed || res.destroyed) return;
			if (!inFlight.enter(user, 1, limit)) return busy();
			let slots = 1;
			const running = new Set<Promise<unknown>>();
			// A call can outlive its connection, so its slot is free only once both are done.
			res.once("close", () => void Promise.allSettled(running).then(() => inFlight.leave(user, slots)));

			let body: unknown;
			const tooSlow = setTimeout(() => req.destroy(), BODY_TIMEOUT_MS);
			try {
				body = await readJson(req).finally(() => clearTimeout(tooSlow));
			} catch (e) {
				if (e instanceof BodyTooLarge) rpcError(res, 413, -32001, e.message, { Connection: "close" });
				else rpcError(res, 400, -32700, "Parse error");
				return;
			}

			const messages = (Array.isArray(body) ? body : [body]) as (RpcMessage | null | undefined)[];
			const ids = messages.filter((m) => m?.id !== undefined && m.method !== undefined).map((m) => m!.id);
			if (ids.length > 1) {
				if (!inFlight.enter(user, ids.length - 1, limit)) return busy();
				slots = ids.length;
			}
			const session = String(req.headers["mcp-session-id"] ?? "");
			for (const m of messages) {
				if (m?.method === "notifications/cancelled" && session) inFlight.cancel(binding, session, m.params?.requestId);
			}
			if (messages.some((m) => isInitializeRequest(m))) res.setHeader("mcp-session-id", randomUUID());

			const requestClient = delegated
				? new TenkiClient("", readEnv("API_ENDPOINT", "API_URL") || undefined, {
						workspaceId: delegated.workspaceId,
						bearerTokenProvider: oauthVerifier!.delegationFor(accessToken, delegated),
						cache: callerCaches.get(binding),
					})
				: client;
			const server = createServer(requestClient, { exposure, running, ...(binding ? { caller: binding.slice(0, 12) } : {}) });
			// DNS-rebinding defence: a browser tricked into calling us sends its own page's host.
			allowedHosts ??= allowedHostsFor(httpServer, host, port, oauthConfig ? [oauthConfig.publicUrl, ...oauthConfig.resources] : []);
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableDnsRebindingProtection: true, allowedHosts });
			const untrack = session ? inFlight.track(binding, session, ids, () => void server.close()) : () => {};
			// Also runs when the client hangs up: closing aborts the call, since its result could no longer be delivered.
			res.once("close", () => {
				untrack();
				void server.close();
			});
			await server.connect(transport);
			await transport.handleRequest(req, res, body);
		} catch (e) {
			// Never echo internals to the client; log server-side only.
			if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
			res.end("internal error");
			console.error("tenki-mcp http error:", (e as Error).message);
		}
	});

	httpServer.listen(port, host, () => {
		console.error(
			`tenki-mcp running on http://${host}:${port}/mcp (Streamable HTTP)` +
				(oauthConfig ? " [OAuth required]" : httpToken ? " [bearer auth required]" : " [loopback only, no auth]"),
		);
	});
	return httpServer;
}
