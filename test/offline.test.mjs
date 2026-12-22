/**
 * OFFLINE test suite — runs with a dummy key and makes ZERO network calls, so CI
 * can gate every push on it (no Tenki token / no data-plane needed). Covers what
 * can be proven without the live API: the server boots (with AND without a
 * credential), advertises a well-formed tool surface, negotiates the protocol,
 * rejects bad tool args PRE-network, and reports auth status without leaking
 * the token.
 *
 *   npm run build && node test/offline.test.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist", "index.js");
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const DUMMY = "tk_offline_dummy_key";

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
	if (cond) { console.log(`  ✓ ${name}`); pass++; }
	else { console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); fail++; }
};

const DEAD_ENDPOINT = "http://127.0.0.1:1";

/** Spawn the server over stdio with a specific env and hand back a live client. */
async function connectWith(env, name) {
	const t = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER],
		env: { ...process.env, TENKI_API_ENDPOINT: DEAD_ENDPOINT, ...env },
		stderr: "ignore",
	});
	const c = new Client({ name, version: "1.0.0" });
	await c.connect(t);
	return c;
}

// 1) UNAUTHENTICATED contract: a missing credential must NOT be fatal. Exiting
// here is what MCP clients report as an opaque "server failed to start", with
// stderr swallowed — so the server boots with tenki_auth_status alone and the
// agent can discover the real problem.
{
	const c = await connectWith({ TENKI_API_KEY: "", TENKI_AUTH_TOKEN: "" }, "offline-noauth");
	const { tools } = await c.listTools();
	check("no credential → server still boots and completes the handshake", true);
	check("no credential → exactly 1 tool registered", tools.length === 1, `${tools.length}: ${tools.map((t) => t.name).join(",")}`);
	check("no credential → that tool is tenki_auth_status", tools[0]?.name === "tenki_auth_status");
	check("auth_status is annotated read-only (survives TENKI_MCP_READONLY)", tools[0]?.annotations?.readOnlyHint === true, JSON.stringify(tools[0]?.annotations));

	const res = await c.callTool({ name: "tenki_auth_status", arguments: {} });
	const s = res.structuredContent ?? {};
	check("auth_status reports authenticated:false", s.authenticated === false, JSON.stringify(s).slice(0, 120));
	check("auth_status reports credential 'none'", s.credential === "none", JSON.stringify(s.credential));
	check("auth_status detail names the env vars to set", ["LUXOR_API_KEY", "LUXOR_AUTH_TOKEN", "TENKI_API_KEY", "TENKI_AUTH_TOKEN"].every((name) => (s.detail ?? "").includes(name)));
	check("auth_status made no network call (no probe error on a dead endpoint)", s.error === undefined, JSON.stringify(s.error));
	await c.close();
}

// 1b) credential KIND is derived from the prefix, and the token never leaks.
// The endpoint is dead, so the live probe fails — which is the point: a set but
// unusable credential reports authenticated:false WITH the reason.
{
	const ORY = "ory_st_offline_dummy_session";
	const c = await connectWith({ TENKI_API_KEY: "", TENKI_AUTH_TOKEN: ORY }, "offline-ory");
	const res = await c.callTool({ name: "tenki_auth_status", arguments: {} });
	const s = res.structuredContent ?? {};
	check("ory_st_ token classified as oauth_session_token", s.credential === "oauth_session_token", JSON.stringify(s.credential));
	check("auth_status names the source env var", s.source === "TENKI_AUTH_TOKEN", JSON.stringify(s.source));
	check("unreachable endpoint → authenticated:false with an error", s.authenticated === false && typeof s.error === "string", JSON.stringify(s).slice(0, 140));
	check("auth_status never echoes the token", !JSON.stringify(res).includes(ORY));
	await c.close();
}

// 1c) LUXOR_* env wins over TENKI_*, and lx_ keys are API keys (Bearer).
{
	const LX = "lx_offline_dummy_key";
	const c = await connectWith({ LUXOR_API_KEY: LX, TENKI_API_KEY: DUMMY, TENKI_AUTH_TOKEN: "ory_st_legacy" }, "offline-luxor");
	const res = await c.callTool({ name: "tenki_auth_status", arguments: {} });
	const s = res.structuredContent ?? {};
	check("LUXOR_API_KEY wins over TENKI_AUTH_TOKEN/TENKI_API_KEY", s.source === "LUXOR_API_KEY", JSON.stringify(s.source));
	check("lx_ key classified as api_key", s.credential === "api_key", JSON.stringify(s.credential));
	check("auth_status never echoes the lx_ key", !JSON.stringify(res).includes(LX));
	await c.close();
}

// 1d) LUXOR_API_KEY is shared with the Luxor Mining Pool key, so only lx_/tk_ values count.
{
	const POOL = "pool-key-123";
	const status = async (env, name) => {
		const c = await connectWith({ LUXOR_AUTH_TOKEN: "", TENKI_AUTH_TOKEN: "", ...env }, name);
		const { tools } = await c.listTools();
		const res = await c.callTool({ name: "tenki_auth_status", arguments: {} });
		await c.close();
		return { s: res.structuredContent ?? {}, tools, raw: JSON.stringify(res) };
	};

	const tk = await status({ LUXOR_API_KEY: "tk_offline_luxor_key", TENKI_API_KEY: DUMMY }, "offline-luxor-tk");
	check("LUXOR_API_KEY with a tk_ value is used", tk.s.source === "LUXOR_API_KEY" && tk.s.credential === "api_key", JSON.stringify(tk.s.source));

	const padded = await status({ LUXOR_API_KEY: "  lx_offline_padded_key ", TENKI_API_KEY: DUMMY }, "offline-luxor-padded");
	check("LUXOR_API_KEY prefix is checked after trimming whitespace", padded.s.source === "LUXOR_API_KEY", JSON.stringify(padded.s.source));

	const fallback = await status({ LUXOR_API_KEY: POOL, TENKI_API_KEY: DUMMY }, "offline-luxor-pool");
	check("non-prefixed LUXOR_API_KEY is ignored → TENKI_API_KEY is used", fallback.s.source === "TENKI_API_KEY" && fallback.s.credential === "api_key", JSON.stringify(fallback.s));
	check("ignored LUXOR_API_KEY value never leaks", !fallback.raw.includes(POOL));

	const none = await status({ LUXOR_API_KEY: POOL, TENKI_API_KEY: "" }, "offline-luxor-pool-only");
	check("non-prefixed LUXOR_API_KEY alone → credential 'none'", none.s.credential === "none" && none.s.authenticated === false, JSON.stringify(none.s).slice(0, 120));
	check("non-prefixed LUXOR_API_KEY alone → unauthenticated mode (1 tool)", none.tools.length === 1, `${none.tools.length}`);

	const session = await status({ LUXOR_AUTH_TOKEN: "ory_st_offline_luxor", LUXOR_API_KEY: "lx_offline_dummy_key", TENKI_API_KEY: DUMMY }, "offline-luxor-token");
	check("LUXOR_AUTH_TOKEN wins over LUXOR_API_KEY and is not prefix-guarded", session.s.source === "LUXOR_AUTH_TOKEN" && session.s.credential === "oauth_session_token", JSON.stringify(session.s.source));
}

// 2) the server over a real MCP client (spawned with a dummy key) — no network hit.
// The API endpoint is pinned to a dead loopback port so the suite's "ZERO
// network calls" promise is enforced, not assumed: if a validation regression
// ever lets a request escape, it fails loudly here instead of reaching
// api.luxor.ai with the dummy key.
const transport = new StdioClientTransport({
	command: process.execPath,
	args: [SERVER],
	env: { ...process.env, TENKI_API_KEY: DUMMY, TENKI_API_ENDPOINT: DEAD_ENDPOINT, LUXOR_MCP_TOOLSETS: "all" },
	stderr: "ignore",
});
const client = new Client({ name: "offline-test", version: "1.0.0" });

try {
	const init = await client.connect(transport);
	const info = client.getServerVersion?.() ?? init?.serverInfo;
	check("handshake → serverInfo name is 'tenki'", info?.name === "tenki", JSON.stringify(info));
	// VERSION in src/server.ts is hand-maintained; this pins it to package.json
	// so a release bump can never ship the two out of sync again.
	check("serverInfo.version matches package.json version", info?.version === PKG.version, `${info?.version} vs ${PKG.version}`);

	const { tools } = await client.listTools();
	const names = tools.map((t) => t.name);
	check("standalone registry terminology is absent", !/registry/i.test(JSON.stringify(tools)));
	check("no duplicate tool names", new Set(names).size === names.length);
	check("every tool name matches ^tenki_[a-z0-9_]+$", names.every((n) => /^tenki_[a-z0-9_]+$/.test(n)));
	check("every tool has a non-empty description", tools.every((t) => typeof t.description === "string" && t.description.length > 0));
	check("every tool has an object inputSchema", tools.every((t) => t.inputSchema?.type === "object"));

	const execTool = tools.find((t) => t.name === "tenki_exec");
	check(
		"tenki_exec carries its annotations",
		execTool?.annotations?.readOnlyHint === false && execTool?.annotations?.openWorldHint === true,
		JSON.stringify(execTool?.annotations),
	);

	// 3) pre-network validation: an out-of-range arg is rejected by zod BEFORE any API call
	let rejected = false;
	try {
		const r = await client.callTool({ name: "tenki_create_sandbox", arguments: { cpu_cores: 999 } });
		rejected = r.isError === true; // some SDK versions return isError instead of throwing
	} catch (e) {
		rejected = /-32602|invalid|validation/i.test(e?.message ?? "");
	}
	check("out-of-range tool arg rejected pre-network (cpu_cores 999)", rejected);

	// 3b) shared schemas reject bad input pre-network: port out of range, unsupported git op.
	// A bare `isError === true` is NOT enough to pass: a validation regression
	// would send the request, hit the dead endpoint, and come back isError with
	// a network message. Only a message naming the schema constraint counts.
	{
		const rejectsPreNetwork = async (name, args, constraintRe) => {
			let msg = "";
			try {
				const r = await client.callTool({ name, arguments: args });
				if (r.isError !== true) return false;
				msg = r.content?.find((c) => c.type === "text")?.text ?? "";
			} catch (e) {
				msg = e?.message ?? "";
			}
			return constraintRe.test(msg) && !/fetch failed|econn|socket|network/i.test(msg);
		};

		check(
			"out-of-range port rejected pre-network (99999)",
			await rejectsPreNetwork("tenki_expose_port", { session_id: "s", port: 99999 }, /65535|less than or equal/i),
		);
		check(
			"removed registry_ref is rejected pre-network instead of silently booting the default image",
			await rejectsPreNetwork("tenki_create_sandbox", { registry_ref: "workspace/template:latest" }, /unrecognized key|registry_ref/i),
		);
		check(
			"git clone without a repo rejected pre-network",
			await rejectsPreNetwork("tenki_git_clone", { session_id: "s" }, /repo/i),
		);
		check(
			"git log max_count above 1000 rejected pre-network",
			await rejectsPreNetwork("tenki_git_log", { session_id: "s", max_count: 5000 }, /1000|less than or equal/i),
		);
		check(
			"whitespace-only session id rejected pre-network",
			await rejectsPreNetwork("tenki_get_sandbox", { session_id: "   " }, /at least 1 character|>=1 characters/i),
		);
		check(
			"empty path rejected pre-network (tenki_read_file)",
			await rejectsPreNetwork("tenki_read_file", { session_id: "s", path: "  " }, /must not be empty or whitespace-only/i),
		);
		check(
			"odd memory_mb rejected pre-network (API requires 2 MiB alignment)",
			await rejectsPreNetwork("tenki_create_sandbox", { memory_mb: 1025 }, /2 MiB/i),
		);
		check(
			"bulk terminate over 100 ids rejected pre-network (API max_items 100)",
			await rejectsPreNetwork("tenki_terminate_sandboxes", { session_ids: Array.from({ length: 101 }, (_, i) => `s${i}`) }, /100/),
		);
		check(
			"get_preview_url with neither id nor slug rejected before any call",
			await rejectsPreNetwork("tenki_get_preview_url", {}, /exactly one of preview_url_id or slug/i),
		);
	}

	// 3c) request-shape contract: tool schemas only advertise fields the API has.
	{
		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		const props = (n) => Object.keys(byName[n]?.inputSchema?.properties ?? {});
		check("removed workspace-settings tools are gone", !["tenki_get_workspace_settings", "tenki_update_workspace_settings", "tenki_get_snapshot_retention_settings", "tenki_update_snapshot_retention_settings"].some((n) => byName[n]));
		check("update_sandbox no longer advertises idle_timeout_minutes (UpdateSession has no such field)", !props("tenki_update_sandbox").includes("idle_timeout_minutes"));
		check("update_sandbox advertises sticky", props("tenki_update_sandbox").includes("sticky"));
		check("list_ssh_gateways takes region/session_id, not workspace_id", props("tenki_list_ssh_gateways").includes("region") && !props("tenki_list_ssh_gateways").includes("workspace_id"));
		check("get_download_url no longer REQUIRES session_id", !(byName["tenki_get_download_url"]?.inputSchema?.required ?? []).includes("session_id"));
		check("get_sandbox takes a metrics window", props("tenki_get_sandbox").includes("metrics_window_seconds"));
		check("create_sandbox advertises egress + volumes + sticky", ["egress_allow_domains", "volumes", "sticky"].every((k) => props("tenki_create_sandbox").includes(k)));
		check("create_sandbox advertises secret_files + secret_policies + tailnet", ["secret_files", "secret_policies", "tailnet"].every((k) => props("tenki_create_sandbox").includes(k)));
		check("list tools advertise search/states/sort_by/include_facets", ["tenki_list_sandboxes", "tenki_list_volumes", "tenki_list_templates", "tenki_list_preview_urls"].every((n) => ["search", "states", "sort_by", "include_facets"].every((k) => props(n).includes(k))));
		check("egress policy tools advertised", ["tenki_create_egress_policy", "tenki_update_egress_policy", "tenki_get_egress_policy", "tenki_list_egress_policies", "tenki_delete_egress_policy"].every((n) => byName[n]));
		check("update/delete egress policy REQUIRE expected_revision", ["tenki_update_egress_policy", "tenki_delete_egress_policy"].every((n) => (byName[n]?.inputSchema?.required ?? []).includes("expected_revision")));
		check("create_sandbox advertises egress_policies + egress_intercept_https + egress_http_rules", ["egress_policies", "egress_intercept_https", "egress_http_rules"].every((k) => props("tenki_create_sandbox").includes(k)));
		check("template build history + delete tools advertised", props("tenki_list_template_builds").includes("template_id") && props("tenki_delete_template_build").includes("build_id"));
		check("fork_sandbox advertised with session_id (required) + count/name_prefix/wait", (byName["tenki_fork_sandbox"]?.inputSchema?.required ?? []).includes("session_id") && ["count", "name_prefix", "wait"].every((k) => props("tenki_fork_sandbox").includes(k)));
		check("list_ci_runner_sizes advertised as a read tool", byName["tenki_list_ci_runner_sizes"]?.annotations?.readOnlyHint === true);
		check("allowed_ports on egress policies + create_sandbox; disable_tailnet on create_sandbox", props("tenki_create_egress_policy").includes("allowed_ports") && props("tenki_update_egress_policy").includes("allowed_ports") && ["egress_allowed_ports", "disable_tailnet"].every((k) => props("tenki_create_sandbox").includes(k)));
		check("Tailscale connection admin methods are not tools", !names.some((n) => /tailnet_(connection|default|runner)/.test(n)));
	}

	// 4) unknown tool → clean error (thrown JSON-RPC error OR isError result), not a crash
	let unknownErr = false;
	try {
		const r = await client.callTool({ name: "tenki_does_not_exist", arguments: {} });
		unknownErr = r?.isError === true;
	} catch {
		unknownErr = true; // any clean rejection is fine — the point is no crash/hang
	}
	check("unknown tool name → clean error", unknownErr);

	await client.close();
} catch (e) {
	console.error("  ✗ " + (e?.message ?? e));
	fail++;
	try { await client.close(); } catch { /* ignore */ }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
