/**
 * The one tool that works without a credential. Clients report a server that
 * exits at startup as "failed to start" and hide stderr, so without a token the
 * server runs with only this tool and an agent can relay what is missing. It
 * reports status; it does not log in and never returns the token.
 */
import { isApiKey, readEnv, resolvedEnvName } from "../env.js";
import { okStructured } from "../result.js";
import { defineTool } from "../tool.js";

/** How the server authenticates API calls. */
export type CredentialKind = "none" | "api_key" | "oauth_session_token" | "session_cookie" | "hosted_oauth";

export interface CredentialInfo {
	kind: CredentialKind;
	/** Env var the token came from, or undefined when there is none. */
	source?: "LUXOR_AUTH_TOKEN" | "LUXOR_API_KEY" | "TENKI_AUTH_TOKEN" | "TENKI_API_KEY";
}

/**
 * Classify the ambient credential WITHOUT returning any of its material.
 * Mirrors the header selection in client.ts (`lx_`/`tk_` → Bearer API key,
 * `ory_st_` → OAuth/Ory session token, anything else → session cookie) and
 * index.ts's precedence (LUXOR_AUTH_TOKEN, LUXOR_API_KEY, TENKI_AUTH_TOKEN, TENKI_API_KEY).
 */
export function describeCredential(env: NodeJS.ProcessEnv = process.env): CredentialInfo {
	const source = resolvedEnvName(env, "AUTH_TOKEN", "API_KEY") as CredentialInfo["source"];
	const raw = source ? env[source]!.trim() : "";
	if (!raw && resolvedEnvName(env, "MCP_OAUTH_ISSUER")) return { kind: "hosted_oauth" };
	if (!raw) return { kind: "none" };
	if (isApiKey(raw)) return { kind: "api_key", source };
	if (raw.startsWith("ory_st_")) return { kind: "oauth_session_token", source };
	return { kind: "session_cookie", source };
}

const CREDENTIAL_HELP: Record<CredentialKind, string> = {
	none: "No credential found. Set LUXOR_API_KEY (an lx_… API key) or LUXOR_AUTH_TOKEN (an ory_st_… session token) in the server's environment (TENKI_API_KEY / TENKI_AUTH_TOKEN still work as the legacy fallback), then restart it. MCP clients pass env through their server config, e.g. `claude mcp add tenki --env LUXOR_API_KEY=lx_… -- npx -y @tenkicloud/mcp`, or the \"env\" block in claude_desktop_config.json / .cursor/mcp.json.",
	api_key: "Authenticated with an API key (Authorization: Bearer).",
	oauth_session_token: "Authenticated with an ory_st_… session token (X-Session-Token). Session tokens expire; an API key is the stabler choice for a long-running server.",
	session_cookie: "Authenticated with a session cookie (the token matched no known key or session prefix, so it is sent as a tenki_session cookie). If that is not what you intended, check the value.",
	hosted_oauth: "Authenticated through the hosted OAuth session for this MCP connection.",
};

export const authTools = [
	defineTool({
		name: "tenki_auth_status",
		title: "Check Credential Status",
		toolset: "core",
		kind: "read",
		description: "Check whether the server has a working Luxor credential, which kind it is, and how to set one if not.",
		input: {},
		async run(_a, { client }) {
			const cred = describeCredential();
			const base = { credential: cred.kind, ...(cred.source ? { source: cred.source } : {}), endpoint: readEnv("API_ENDPOINT", "API_URL") || "https://api.luxor.ai" };
			if (!client || cred.kind === "none") return okStructured({ ...base, authenticated: false, detail: CREDENTIAL_HELP.none });
			try {
				const { ownerType, ownerId, workspaces } = await client.control("WhoAmI", {});
				const identity = { ownerType, ownerId, ...(Array.isArray(workspaces) ? { workspaces: workspaces.length } : {}) };
				return okStructured({ ...base, authenticated: true, identity, detail: CREDENTIAL_HELP[cred.kind] });
			} catch (e) {
				const detail =
					cred.kind === "hosted_oauth"
						? "The hosted OAuth session is present, but the identity probe failed. Run MCP login again."
						: `A credential is set (from ${cred.source}) but the identity probe failed — it may be expired or revoked, or the endpoint may be wrong. ${CREDENTIAL_HELP.none}`;
				return okStructured({ ...base, authenticated: false, error: (e as Error).message, detail });
			}
		},
	}),
];
