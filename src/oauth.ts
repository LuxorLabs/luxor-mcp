import { createHash } from "node:crypto";
import type http from "node:http";
import { LoginRejected } from "./client.js";
import { readEnv } from "./env.js";

const DEFAULT_SCOPE = "mcp";
const DEFAULT_RESOURCE_NAME = "Luxor MCP";
const FETCH_TIMEOUT_MS = 8_000;
const TOKEN_CACHE_MS = 15_000;
const MAX_CACHED_TOKENS = 2_000;
/** Renew a delegation this long before it expires, so a request that starts now still arrives in time. */
const DELEGATION_MARGIN_MS = 20_000;
const DEFAULT_DELEGATION_MS = 60_000;
const EXCHANGE_PROCEDURE =
	"/tenki.cloud.identity.private.v1beta1.IdentityPrivateService/ExchangeMcpOAuthToken";

type JsonRecord = Record<string, any>;

export interface OAuthConfig {
	issuer: string;
	resource: string;
	/** Every accepted resource URI (first is `resource`), e.g. one per served domain. */
	resources: string[];
	publicUrl: string;
	metadataUrl: string;
	identityUrl: string;
	identityServiceToken: string;
	scope: string;
	resourceName: string;
}

export interface DelegatedAuthorization {
	tokenDigest: string;
	subject: string;
	workspaceId: string;
	clientId: string;
	scope: string[];
	expiresAt?: number;
	apiDelegationToken: string;
	/** When the API stops accepting apiDelegationToken. Far sooner than the access token itself. */
	delegationExpiresAt?: number;
}

/** The identity service did not answer, so nothing is known about the token. */
export class IdentityUnavailable extends Error {}

/** `exp` of a JWT we were just handed by the identity service. Used only to schedule renewal, never to authorize. */
function jwtExpiry(token: string): number | undefined {
	try {
		const { exp } = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: unknown };
		return typeof exp === "number" ? exp * 1000 : undefined;
	} catch {
		return undefined;
	}
}

function trimUrl(value: string): string {
	return value.trim().replace(/\/+$/, "");
}

export function loadOAuthConfig(): OAuthConfig | null {
	const issuer = trimUrl(readEnv("MCP_OAUTH_ISSUER") || "");
	const identityUrl = trimUrl(readEnv("MCP_IDENTITY_URL") || "");
	const identityServiceToken = (readEnv("MCP_IDENTITY_SERVICE_TOKEN") || "").trim();
	const publicUrl = trimUrl(readEnv("MCP_PUBLIC_URL") || "");
	if (!issuer && !identityUrl && !identityServiceToken && !publicUrl) return null;
	if (!issuer || !identityUrl || !identityServiceToken || !publicUrl) {
		throw new Error(
			"TENKI_MCP_OAUTH_ISSUER, TENKI_MCP_IDENTITY_URL, TENKI_MCP_IDENTITY_SERVICE_TOKEN, and TENKI_MCP_PUBLIC_URL must be set together.",
		);
	}

	const configured = (readEnv("MCP_OAUTH_RESOURCE") || "").split(",").map(trimUrl).filter(Boolean);
	const resources = configured.length ? Array.from(new Set(configured)) : [`${publicUrl}/mcp`];
	return {
		issuer,
		resource: resources[0]!,
		resources,
		publicUrl,
		metadataUrl: `${publicUrl}/.well-known/oauth-protected-resource/mcp`,
		identityUrl,
		identityServiceToken,
		scope: (readEnv("MCP_OAUTH_SCOPE") || DEFAULT_SCOPE).trim(),
		resourceName: (readEnv("MCP_RESOURCE_NAME") || DEFAULT_RESOURCE_NAME).trim(),
	};
}

function tokenDigest(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

const REFUSAL_REASONS = new Set(["SERVICE_TOKEN_REJECTED", "MCP_LOGIN_REJECTED"]);
const UTF8_STRICT = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeBase64(value: string): Uint8Array | undefined {
	if (value.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
	if (value.endsWith("=") && value.length % 4 !== 0) return undefined;
	const bytes = Buffer.from(value, "base64");
	const canonical = bytes.toString("base64");
	return (value.endsWith("=") ? canonical === value : canonical.replace(/=+$/, "") === value) ? bytes : undefined;
}

function readVarint(bytes: Uint8Array, offset: number): [bigint, number] | undefined {
	let value = 0n;
	for (let shift = 0n; shift < 64n; shift += 7n) {
		if (offset >= bytes.length) return undefined;
		const byte = bytes[offset++]!;
		if (shift === 63n && byte > 1) return undefined;
		value |= BigInt(byte & 0x7f) << shift;
		if ((byte & 0x80) === 0) return [value, offset];
	}
	return undefined;
}

/** Field 1 (`reason`) of a base64-encoded `google.rpc.ErrorInfo` protobuf, or undefined if absent or malformed. */
function errorInfoReason(value: string): string | undefined {
	const bytes = decodeBase64(value);
	if (!bytes) return undefined;
	let offset = 0;
	let reason: string | undefined;
	while (offset < bytes.length) {
		const tagRead = readVarint(bytes, offset);
		if (!tagRead) return undefined;
		const [tag, afterTag] = tagRead;
		offset = afterTag;
		const field = tag >> 3n;
		const wire = Number(tag & 7n);
		if (field < 1n || field > 0x1fffffffn) return undefined;
		if (wire === 0) {
			if (field === 1n) return undefined;
			const val = readVarint(bytes, offset);
			if (!val) return undefined;
			offset = val[1];
		} else if (wire === 1) {
			if (field === 1n || offset + 8 > bytes.length) return undefined;
			offset += 8;
		} else if (wire === 2) {
			const lenRead = readVarint(bytes, offset);
			if (!lenRead) return undefined;
			const [len, start] = lenRead;
			if (len > BigInt(bytes.length - start)) return undefined;
			offset = start + Number(len);
			if (field === 1n) {
				try {
					reason = UTF8_STRICT.decode(bytes.subarray(start, offset));
				} catch {
					return undefined;
				}
			}
		} else if (wire === 5) {
			if (field === 1n || offset + 4 > bytes.length) return undefined;
			offset += 4;
		} else {
			return undefined;
		}
	}
	return reason;
}

/** Why Identity refused, from the first matching ErrorInfo detail of a Connect error. */
function refusalReason(body: JsonRecord | undefined): string | undefined {
	if (!Array.isArray(body?.details)) return undefined;
	for (const d of body.details) {
		if (!d || typeof d !== "object" || d.type !== "google.rpc.ErrorInfo" || typeof d.value !== "string") continue;
		const reason = errorInfoReason(d.value);
		if (reason && REFUSAL_REASONS.has(reason)) return reason;
	}
	return undefined;
}

/** The exchange response, or null when the identity service rejected the caller's token. Throws IdentityUnavailable for anything else. */
async function exchange(url: string, init: RequestInit): Promise<JsonRecord | null> {
	let status = 0;
	let body: JsonRecord | undefined;
	try {
		// A followed redirect would hand the service token and the login to wherever it points.
		const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
		status = response.status;
		body = JSON.parse((await response.text()) || "{}") as JsonRecord;
	} catch {
		/* handled below: no usable answer */
	}
	if (body && status >= 200 && status < 300) return body;
	// Without a code the answer came from something in between. A refused service token has the same codes as a refused login; the reason tells them apart.
	const reason = refusalReason(body);
	// Identity releases without reasons say it only in the message.
	const ownToken = reason ? reason === "SERVICE_TOKEN_REJECTED" : /service token/i.test(String(body?.message ?? ""));
	if ((body?.code === "unauthenticated" || body?.code === "permission_denied") && !ownToken) return null;
	throw new IdentityUnavailable(`identity service returned ${status ? `HTTP ${status}` : "no response"}${ownToken ? ": this server's service token was refused" : ""}`);
}

export class OAuthTokenVerifier {
	private readonly cache = new Map<string, { authorization: DelegatedAuthorization; cachedUntil: number }>();
	private readonly inflight = new Map<string, Promise<DelegatedAuthorization | null>>();

	constructor(private readonly config: OAuthConfig) {}

	/** The caller behind an access token, or null when it is not valid. Throws IdentityUnavailable when that cannot be told. */
	async verify(token: string): Promise<DelegatedAuthorization | null> {
		const digest = tokenDigest(token);
		const cached = this.cache.get(digest);
		if (cached && cached.cachedUntil > Date.now()) return cached.authorization;
		let pending = this.inflight.get(digest);
		if (!pending) {
			pending = this.exchangeToken(token, digest).finally(() => this.inflight.delete(digest));
			this.inflight.set(digest, pending);
		}
		return pending;
	}

	/**
	 * A source of API credentials for one request. Long tool calls outlive the
	 * delegation they started with, so it is renewed from the same access token,
	 * and only for the same caller.
	 */
	delegationFor(token: string, initial: DelegatedAuthorization): () => Promise<string> {
		let current = initial;
		const binding = authorizationBinding(initial);
		return async () => {
			if ((current.delegationExpiresAt ?? 0) - DELEGATION_MARGIN_MS > Date.now()) return current.apiDelegationToken;
			this.cache.delete(current.tokenDigest);
			const renewed = await this.verify(token).catch((e: unknown) => {
				if (!(e instanceof IdentityUnavailable)) throw e;
				console.error(`luxor-mcp: ${e.message}`);
				throw new Error("The login behind this connection could not be checked right now, so the call stopped. Earlier steps may have taken effect; check before repeating it.");
			});
			if (!renewed || authorizationBinding(renewed) !== binding) throw new LoginRejected("The login behind this connection is no longer valid. Reconnect the server.");
			current = renewed;
			return current.apiDelegationToken;
		};
	}

	private async exchangeToken(token: string, digest: string): Promise<DelegatedAuthorization | null> {
		const body = await exchange(`${this.config.identityUrl}${EXCHANGE_PROCEDURE}`, {
			method: "POST",
			headers: {
				"X-Service-Token": this.config.identityServiceToken,
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
			},
			body: JSON.stringify({ accessToken: token }),
		});
		if (!body) return null;

		const subject = typeof body.subject === "string" ? body.subject.trim() : "";
		const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
		const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
		const apiDelegationToken =
			typeof body.apiDelegationToken === "string" ? body.apiDelegationToken.trim() : "";
		const scope = stringArray(body.scopes);
		const expiresAtUnix = Number(body.expiresAtUnix);
		const expiresAt = Number.isFinite(expiresAtUnix) ? expiresAtUnix * 1000 : undefined;
		if (!subject || !workspaceId || !clientId || !apiDelegationToken) throw new IdentityUnavailable("identity service returned an incomplete answer");
		if (!scope.includes(this.config.scope) || (expiresAt !== undefined && expiresAt <= Date.now())) return null;

		const authorization: DelegatedAuthorization = {
			tokenDigest: digest,
			subject,
			workspaceId,
			clientId,
			scope,
			...(expiresAt !== undefined ? { expiresAt } : {}),
			apiDelegationToken,
			delegationExpiresAt: jwtExpiry(apiDelegationToken) ?? Date.now() + DEFAULT_DELEGATION_MS,
		};
		const now = Date.now();
		if (this.cache.size >= MAX_CACHED_TOKENS) {
			for (const [key, entry] of this.cache) if (entry.cachedUntil <= now) this.cache.delete(key);
			if (this.cache.size >= MAX_CACHED_TOKENS) this.cache.delete(this.cache.keys().next().value!);
		}
		this.cache.set(digest, { authorization, cachedUntil: Math.min(now + TOKEN_CACHE_MS, expiresAt ?? Number.POSITIVE_INFINITY) });
		return authorization;
	}
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		Pragma: "no-cache",
	});
	res.end(JSON.stringify(body));
}

export class OAuthResourceRoutes {
	constructor(private readonly config: OAuthConfig) {}

	async handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
		if (url.pathname === "/.well-known/oauth-protected-resource/mcp" || url.pathname === "/.well-known/oauth-protected-resource") {
			json(res, 200, {
				resource: resourceForHost(this.config, req.headers.host),
				authorization_servers: [this.config.issuer],
				scopes_supported: [this.config.scope, "offline_access"],
				bearer_methods_supported: ["header"],
				resource_name: this.config.resourceName,
			});
			return true;
		}
		if (url.pathname === "/healthz") {
			json(res, 200, { status: "ok" });
			return true;
		}
		return false;
	}
}

/** The configured resource whose host matches the request (RFC 9728 requires an exact match), else the first. */
export function resourceForHost(config: Pick<OAuthConfig, "resource" | "resources">, host: string | undefined): string {
	return matchResource(config.resources, host) ?? config.resource;
}

/** Protected-resource metadata URL to advertise in a challenge, on the same host as the matched resource. */
export function metadataUrlForHost(config: Pick<OAuthConfig, "resources" | "publicUrl" | "metadataUrl">, host: string | undefined): string {
	const matched = matchResource(config.resources, host);
	if (!matched || sameHost(config.publicUrl, host)) return config.metadataUrl;
	return `${new URL(matched).origin}/.well-known/oauth-protected-resource/mcp`;
}

function matchResource(resources: string[], host: string | undefined): string | undefined {
	return resources.find((resource) => sameHost(resource, host));
}

/** Whether a Host header names the URL's host; an explicit default port (`:443` for https) still matches. */
function sameHost(value: string, host: string | undefined): boolean {
	if (!host || /[\s/?#@\\]/.test(host) || !URL.canParse(value)) return false;
	const url = new URL(value);
	const candidate = `${url.protocol}//${host}`;
	return URL.canParse(candidate) && new URL(candidate).host === url.host;
}

export function bearerToken(header: string | undefined): string | null {
	const match = /^Bearer (.+)$/.exec(header ?? "");
	return match?.[1]?.trim() || null;
}

export function authorizationBinding(authorization: DelegatedAuthorization): string {
	return createHash("sha256")
		.update(JSON.stringify([authorization.subject, authorization.workspaceId, authorization.clientId]))
		.digest("hex");
}
