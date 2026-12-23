/** The hosted transport: restarts, replicas, URL scoping, cancellation, limits and login. */
import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { TenkiClient } from "../dist/client.js";
import { startHttp } from "../dist/http.js";
import { FakeApi, err, text } from "./fake-api.mjs";

process.env.LUXOR_MCP_AUDIT = "0";
const SID = "00000000-0000-4000-8000-000000000001";
const servers = [];
let api;

async function serve(client) {
	const server = startHttp(client, 0);
	if (!server.listening) await once(server, "listening");
	servers.push(server);
	return `http://127.0.0.1:${server.address().port}/mcp`;
}
async function stopAll() {
	for (const s of servers.splice(0)) {
		s.closeAllConnections();
		await new Promise((r) => s.close(r));
	}
}
async function connect(url, headers = {}) {
	const client = new Client({ name: "http", version: "1" });
	const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
	await client.connect(transport);
	return { client, transport };
}
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const rpc = (method, params = {}, id = 1) => JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params });
const callExec = (command, id = 1) => rpc("tools/call", { name: "tenki_exec", arguments: { session_id: SID, command } }, id);
const post = (url, body, headers = {}, init = {}) => fetch(url, { method: "POST", headers: { ...HEADERS, ...headers }, body, ...init });
async function until(cond, ms = 3000) {
	for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error("condition not reached");
}

before(async () => (api = await FakeApi.start()));
after(() => api.stop());
beforeEach(() => {
	api.calls.length = 0;
	api.handlers = {};
	api.sessions.clear();
	api.addSession();
});
afterEach(stopAll);

describe("stateless", () => {
	const upstream = () => new TenkiClient("lx_test", api.url);

	test("a client survives a server restart", async () => {
		const server = startHttp(upstream(), 0);
		if (!server.listening) await once(server, "listening");
		const { port } = server.address();
		const { client } = await connect(`http://127.0.0.1:${port}/mcp`);
		await client.listTools();
		server.closeAllConnections();
		await new Promise((r) => server.close(r));
		await sleep(50); // the client's pool notices the closed socket
		servers.push(startHttp(upstream(), port));
		await once(servers.at(-1), "listening");
		assert.notEqual((await client.callTool({ name: "tenki_whoami", arguments: {} })).isError, true);
	});
	test("requests of one client may reach different replicas", async () => {
		const [a, b] = [await serve(upstream()), await serve(upstream())];
		const init = await post(a, rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } }));
		const session = init.headers.get("mcp-session-id");
		assert.ok(session);
		assert.equal((await post(b, rpc("tools/list"), { "mcp-session-id": session })).status, 200);
	});
	test("a flood of initializations does not lock anyone out", async () => {
		const url = await serve(upstream());
		const init = rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } });
		for (let i = 0; i < 6; i++) {
			const statuses = await Promise.all(Array.from({ length: 100 }, async () => { const r = await post(url, init); await r.text(); return r.status; }));
			assert.deepEqual([...new Set(statuses)], [200]);
		}
	});
	test("GET has no stream to offer and DELETE is accepted", async () => {
		const url = await serve(upstream());
		const get = await fetch(url, { headers: { Accept: "text/event-stream" } });
		assert.equal(get.status, 405);
		assert.match(get.headers.get("allow"), /POST/);
		assert.equal((await fetch(url, { method: "DELETE", headers: { "mcp-session-id": "x" } })).status, 200);
	});
	test("a forged Host is refused", async () => {
		const { port } = new URL(await serve(upstream()));
		const status = await new Promise((resolve) => {
			const req = http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST", headers: { ...HEADERS, Host: "evil.example" } }, (r) => (r.resume(), resolve(r.statusCode)));
			req.end(rpc("tools/list"));
		});
		assert.equal(status, 403);
	});
});

describe("URL scoping", () => {
	afterEach(() => {
		delete process.env.LUXOR_MCP_TOOLSETS;
		delete process.env.LUXOR_MCP_READONLY;
	});
	const names = async (url) => (await connect(url)).client.listTools().then((r) => r.tools.map((t) => t.name));
	const status = async (url) => (await post(url, rpc("tools/list"))).status;

	test("toolsets and read_only pick what one connection sees", async () => {
		const url = await serve(new TenkiClient("lx_test", api.url));
		assert.ok(!(await names(url)).includes("tenki_git_log"));
		assert.ok((await names(`${url}?toolsets=core,git`)).includes("tenki_git_log"));
		const ro = await names(`${url}?read_only=true`);
		assert.ok(ro.includes("tenki_read_file") && !ro.includes("tenki_exec"));
	});
	test("read_only binds the calls, not only the list", async () => {
		const url = await serve(new TenkiClient("lx_test", api.url));
		for (const q of ["read_only=true", "readonly", "read-only=1", "readOnly=TRUE", "read_only=false&readonly=1"]) {
			assert.match(await (await post(`${url}?${q}`, callExec("id"))).text(), /read-only/, q);
		}
		assert.deepEqual(api.methods(), []);
	});
	test("a mistake is refused instead of leaving the connection wider than asked", async () => {
		const url = await serve(new TenkiClient("lx_test", api.url));
		for (const q of ["read_only=ja", "readonlly=true", "toolset=git", "toolsets=gti", "toolsets=", "no_write=1"]) assert.equal(await status(`${url}?${q}`), 400, q);
		assert.equal(await status(`${url}?utm_source=x`), 200);
	});
	test("a URL cannot widen what the operator set", async () => {
		process.env.LUXOR_MCP_TOOLSETS = "core";
		process.env.LUXOR_MCP_READONLY = "1";
		const url = await serve(new TenkiClient("lx_test", api.url));
		const seen = await names(`${url}?toolsets=all&read_only=false`);
		assert.ok(!seen.includes("tenki_exec") && !seen.includes("tenki_git_log") && seen.includes("tenki_read_file"));
		assert.equal(await status(`${url}?toolsets=git`), 400);
	});
});

describe("cancellation", () => {
	const slow = () => {
		api.handlers.Run = () => sleep(5000, { exitCode: 0 }, { ref: false });
	};
	const execCall = () => api.of("Run")[0];

	test("a client that hangs up stops the request to the API", async () => {
		slow();
		const url = await serve(new TenkiClient("lx_test", api.url));
		const gone = new AbortController();
		const pending = post(url, callExec("x"), {}, { signal: gone.signal }).then((r) => r.text()).catch(() => {});
		await until(execCall);
		gone.abort();
		await until(() => execCall().aborted);
		await pending;
	});
	test("a cancel notification reaches the call it names, and only that one", async () => {
		slow();
		const url = await serve(new TenkiClient("lx_test", api.url));
		const [a, b] = [await connect(url), await connect(url)];
		assert.notEqual(a.transport.sessionId, b.transport.sessionId);
		const stop = new AbortController();
		const args = { name: "tenki_exec", arguments: { session_id: SID, command: "x" } };
		const cancelled = a.client.callTool(args, undefined, { signal: stop.signal }).catch((e) => e);
		await until(() => api.of("Run").length === 1);
		void b.client.callTool(args).catch(() => {});
		await until(() => api.of("Run").length === 2);
		stop.abort();
		await until(() => api.of("Run")[0].aborted);
		assert.ok((await cancelled) instanceof Error);
		await sleep(100);
		assert.equal(api.of("Run")[1].aborted, false);
		await b.client.close();
	});
});

describe("OAuth", () => {
	let identity, mode, exchanges, ttl, checking, checked, elsewhere;
	const callers = { "token-a": "user-a", "token-b": "user-b" };
	const clientIds = {};
	const jwt = (sub, exp) => `h.${Buffer.from(JSON.stringify({ sub, exp, n: exchanges })).toString("base64url")}.s`;
	before(async () => {
		identity = http.createServer(async (req, res) => {
			let raw = "";
			for await (const c of req) raw += c;
			const reply = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
			const { accessToken } = JSON.parse(raw);
			checking = accessToken;
			await sleep(20);
			checked = accessToken;
			if (mode === "down") return reply(503, { code: "unavailable", message: "no" });
			if (mode === "html") return res.writeHead(502).end("<html>bad gateway</html>");
			if (mode === "bad service token") return reply(401, { code: "unauthenticated", message: "invalid service token" });
			if (mode === "service token without access") return reply(403, { code: "permission_denied", message: "service token not authorized for this procedure" });
			if (mode === "reworded service token") return reply(401, { code: "unauthenticated", message: "caller refused", details: [{ type: "google.rpc.ErrorInfo", value: "ChZTRVJWSUNFX1RPS0VOX1JFSkVDVEVEEgt0ZW5raS5jbG91ZA" }] });
			if (mode === "login reason") return reply(403, { code: "permission_denied", message: "not a service token problem", details: [null, { type: "google.rpc.ErrorInfo", value: "ChJNQ1BfTE9HSU5fUkVKRUNURUQSC3RlbmtpLmNsb3Vk" }] });
			if (mode && typeof mode === "object") return reply(mode.status, mode.body);
			if (mode === "proxy 403") return res.writeHead(403).end("<html>forbidden</html>");
			if (mode === "empty 401") return res.writeHead(401).end();
			if (mode === "redirect") return res.writeHead(307, { Location: elsewhere }).end();
			if (mode === "incomplete") return reply(200, {});
			const user = callers[accessToken];
			if (!user || mode === "revoked") return reply(401, { code: "unauthenticated", message: "no" });
			exchanges++;
			reply(200, { subject: user, workspaceId: "ws-1", clientId: clientIds[accessToken] ?? "c", scopes: ["mcp"], expiresAtUnix: Date.now() / 1000 + 3600, apiDelegationToken: jwt(user, Date.now() / 1000 + ttl) });
		});
		identity.listen(0, "127.0.0.1");
		await once(identity, "listening");
	});
	after(() => new Promise((r) => (identity.closeAllConnections(), identity.close(r))));
	let saved;
	beforeEach(() => {
		[mode, exchanges, ttl] = ["up", 0, 60];
		saved = { ...process.env };
		Object.assign(process.env, {
			LUXOR_MCP_OAUTH_ISSUER: "https://oauth.test",
			LUXOR_MCP_IDENTITY_URL: `http://127.0.0.1:${identity.address().port}`,
			LUXOR_MCP_IDENTITY_SERVICE_TOKEN: "svc",
			LUXOR_MCP_PUBLIC_URL: "http://127.0.0.1",
			LUXOR_API_ENDPOINT: api.url,
		});
	});
	afterEach(() => {
		for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
	});
	const as = (token) => ({ Authorization: `Bearer ${token}` });

	test("a bad token is challenged; an identity outage is not", async () => {
		const url = await serve(null);
		const bad = await post(url, rpc("tools/list"), as("nope"));
		assert.equal(bad.status, 401);
		assert.match(bad.headers.get("www-authenticate"), /resource_metadata=/);
		for (mode of ["down", "html", "bad service token", "service token without access", "reworded service token", "proxy 403", "empty 401", "incomplete"]) {
			const out = await post(url, rpc("tools/list"), as("token-a"));
			assert.equal(out.status, 503, mode);
			assert.equal(out.headers.get("www-authenticate"), null);
			assert.ok(out.headers.get("retry-after"));
		}
	});
	test("Identity's reason decides, whatever its message says", async () => {
		const url = await serve(null);
		mode = "login reason";
		assert.equal((await post(url, rpc("tools/list"), as("token-a"))).status, 401);
	});
	test("ErrorInfo parsing checks only field 1, rejects malformed values, and honors detail order", async () => {
		const pbBytes = (field, buf) => Buffer.concat([Buffer.from([(field << 3) | 2, buf.length]), buf]);
		const pbStr = (field, s) => pbBytes(field, Buffer.from(s));
		const errorInfo = (value) => ({ type: "google.rpc.ErrorInfo", value });
		const unpadded = (buf) => buf.toString("base64").replace(/=+$/, "");
		const url = await serve(null);
		const cases = [
			["domain text", { code: "permission_denied", message: "not a service token problem", details: [errorInfo(unpadded(Buffer.concat([pbStr(2, "SERVICE_TOKEN_REJECTED"), pbStr(1, "MCP_LOGIN_REJECTED")])))] }],
			["metadata text", { code: "permission_denied", message: "not a service token problem", details: [errorInfo(unpadded(Buffer.concat([pbStr(1, "MCP_LOGIN_REJECTED"), pbBytes(3, Buffer.concat([pbStr(1, "cause"), pbStr(2, "SERVICE_TOKEN_REJECTED")]))])))] }],
			["prefix collision", { code: "unauthenticated", message: "caller refused", details: [errorInfo(unpadded(pbStr(1, "SERVICE_TOKEN_REJECTED_OTHER")))] }],
			["malformed base64", { code: "unauthenticated", message: "caller refused", details: [errorInfo("ChZTRVJWSUNFX1RPS0VOX1JFSkVDVEVEEgt0ZW5raS5jbG91ZA!")] }],
			["truncated protobuf", { code: "unauthenticated", message: "caller refused", details: [errorInfo(unpadded(Buffer.concat([pbStr(1, "SERVICE_TOKEN_REJECTED"), Buffer.from([0x12, 0x05, 0x61])])))] }],
			["invalid utf-8", { code: "unauthenticated", message: "caller refused", details: [errorInfo(unpadded(pbBytes(1, Buffer.concat([Buffer.from([0xff]), Buffer.from("SERVICE_TOKEN_REJECTED")]))))] }],
			["co-occurring details", { code: "permission_denied", message: "not a service token problem", details: [errorInfo("ChJNQ1BfTE9HSU5fUkVKRUNURUQSC3RlbmtpLmNsb3Vk"), errorInfo("ChZTRVJWSUNFX1RPS0VOX1JFSkVDVEVEEgt0ZW5raS5jbG91ZA")] }],
		];
		for (const [label, body] of cases) {
			mode = { status: body.code === "permission_denied" ? 403 : 401, body };
			const out = await post(url, rpc("tools/list"), as("token-a"));
			assert.equal(out.status, 401, label);
			assert.match(out.headers.get("www-authenticate"), /resource_metadata=/, label);
		}
		mode = { status: 401, body: { code: "unauthenticated", message: "caller refused", details: [errorInfo("ChZTRVJWSUNFX1RPS0VOX1JFSkVDVEVEEgt0ZW5raS5jbG91ZA==")] } };
		assert.equal((await post(url, rpc("tools/list"), as("token-a"))).status, 503, "padded base64");
	});
	test("the exchange never follows a redirect", async () => {
		let reached = 0;
		const other = http.createServer((req, res) => (reached++, req.resume(), res.end("{}"))).listen(0, "127.0.0.1");
		await once(other, "listening");
		try {
			elsewhere = `http://localhost:${other.address().port}/`;
			const url = await serve(null);
			mode = "redirect";
			assert.equal((await post(url, rpc("tools/list"), as("token-a"))).status, 503);
			assert.equal(reached, 0);
		} finally {
			other.closeAllConnections();
			other.close();
		}
	});
	test("concurrent requests with one token share one exchange", async () => {
		const url = await serve(null);
		await Promise.all(Array.from({ length: 10 }, () => post(url, rpc("tools/list"), as("token-a")).then((r) => r.text())));
		assert.equal(exchanges, 1);
	});
	test("a call that outlives its API credential continues with a fresh one", async () => {
		ttl = 21;
		const seen = [];
		api.handlers.WhoAmI = (_b, req) => (seen.push(JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url"))), { ownerType: "USER", ownerId: "u", workspaces: [{ workspaceId: "ws-1" }] });
		api.handlers.CreateSession = async (_b, req) => {
			seen.push(JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url")));
			return { session: { id: SID, state: "SESSION_STATE_CREATING" } };
		};
		let polls = 0;
		api.handlers.GetSession = async (_b, req) => {
			seen.push(JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url")));
			return { session: { id: SID, state: ++polls > 3 ? "SESSION_STATE_RUNNING" : "SESSION_STATE_CREATING" } };
		};
		const url = await serve(null);
		const body = await (await post(url, rpc("tools/call", { name: "tenki_create_sandbox", arguments: {} }), as("token-a"))).text();
		assert.match(body, /RUNNING/);
		assert.ok(new Set(seen.map((t) => t.n)).size > 1, "the credential was renewed during the call");
		assert.ok(seen.every((t) => t.sub === "user-a"));
	});
	test("a login revoked during a call stops it", async () => {
		ttl = 1;
		api.handlers.CreateSession = () => ((mode = "revoked"), { session: { id: SID, state: "SESSION_STATE_CREATING" } });
		const url = await serve(null);
		assert.match(await (await post(url, rpc("tools/call", { name: "tenki_create_sandbox", arguments: {} }), as("token-a"))).text(), /isError\\?":true|no longer valid/);
		assert.equal(api.of("GetSession").length, 0);
	});
	test("an identity outage during a call stops it without internal details", async () => {
		const url = await serve(null);
		for (const outage of ["down", "bad service token", "proxy 403"]) {
			[mode, ttl] = ["up", 1];
			api.calls.length = 0;
			const token = `outage-${outage}`;
			callers[token] = "user-a";
			api.handlers.CreateSession = () => ((mode = outage), { session: { id: SID, state: "SESSION_STATE_CREATING" } });
			const body = await (await post(url, rpc("tools/call", { name: "tenki_create_sandbox", arguments: {} }), as(token))).text();
			assert.match(body, /could not be checked right now/, outage);
			assert.doesNotMatch(body, /identity service|service token|HTTP \d/i, outage);
			assert.equal(api.of("CreateSession").length, 1);
			assert.equal(api.of("GetSession").length, 0);
		}
	});
	test("run_code removes its sandbox after a short identity outage", async () => {
		ttl = 1;
		callers["short-outage"] = "user-a";
		api.handlers.Run = () => ((mode = "down"), setTimeout(() => (mode = "up"), 200), { exitCode: 0 });
		const url = await serve(null);
		assert.match(await (await post(url, rpc("tools/call", { name: "tenki_run_code", arguments: { language: "shell", code: "true" } }), as("short-outage"))).text(), /exitCode\\?":0/);
		await until(() => api.of("TerminateSession").length === 1);
	});
	test("a sandbox run_code can no longer remove is deleted soon after it pauses", async () => {
		ttl = 1;
		callers["revoked-in-run"] = "user-a";
		api.handlers.Run = () => ((mode = "revoked"), (checking = undefined), { exitCode: 0 });
		const url = await serve(null);
		await (await post(url, rpc("tools/call", { name: "tenki_run_code", arguments: { language: "shell", code: "true" } }), as("revoked-in-run"))).text();
		await until(() => checking === "revoked-in-run");
		checking = undefined;
		await sleep(1200);
		assert.equal(checking, undefined, "a rejected login is not checked again");
		assert.equal(api.of("TerminateSession").length, 0);
		assert.equal(api.last("CreateSession").pauseRetention, "60s");
	});
	test("one caller cannot cancel another's call, or use up its slots", async () => {
		api.handlers.Run = () => sleep(3000, { exitCode: 0 }, { ref: false });
		const url = await serve(null);
		const session = { "mcp-session-id": "same" };
		const quiet = (p) => p.then((r) => r.text()).catch(() => {});
		void quiet(post(url, callExec("x", 7), { ...as("token-a"), ...session }));
		await until(() => api.of("Run").length === 1);
		await post(url, rpc("notifications/cancelled", { requestId: 7 }, null), { ...as("token-b"), ...session });
		await sleep(100);
		assert.equal(api.of("Run")[0].aborted, false);

		for (let i = 0; i < 31; i++) void quiet(post(url, callExec("x", 100 + i), as("token-a")));
		await until(() => api.of("Run").length === 32);
		const over = await post(url, rpc("tools/list"), as("token-a"));
		assert.equal(over.status, 429);
		assert.ok(over.headers.get("retry-after"));
		assert.equal((await post(url, rpc("tools/list"), as("token-b"))).status, 200);

		await post(url, rpc("notifications/cancelled", { requestId: 7 }, null), { ...as("token-b"), ...session });
	});
	const slow = (ms = 3000) => (api.handlers.Run = () => sleep(ms, { exitCode: 0 }, { ref: false }));
	const listStatus = async (url, token) => (await post(url, rpc("tools/list"), as(token))).status;

	test("clients that leave while their login is checked do not use up slots", async () => {
		const url = await serve(null);
		for (let round = 0; round < 40; round++) {
			const gone = new AbortController();
			const token = `user-a-${round}`;
			callers[token] = "user-a";
			checking = undefined;
			const p = post(url, rpc("tools/list"), as(token), { signal: gone.signal }).catch(() => {});
			await until(() => checking === token);
			gone.abort();
			await p;
			await until(() => checked === token);
		}
		await sleep(60);
		assert.equal(await listStatus(url, "token-a"), 200);
	});
	test("a batch takes one slot per call", async () => {
		slow();
		const url = await serve(null);
		const batch = (n, from = 1) => `[${Array.from({ length: n }, (_, i) => callExec("x", from + i)).join(",")}]`;
		assert.equal((await post(url, batch(33), as("token-a"))).status, 429);
		assert.equal(await listStatus(url, "token-a"), 200);
		const gone = new AbortController();
		const p = post(url, batch(32), as("token-a"), { signal: gone.signal }).then((r) => r.text()).catch(() => {});
		await until(() => api.of("Run").length === 32);
		assert.equal(await listStatus(url, "token-a"), 429);
		gone.abort();
		await p;
		await until(() => api.of("Run").every((c) => c.aborted));
		await sleep(50);
		const lists = `[${Array.from({ length: 32 }, (_, i) => rpc("tools/list", {}, i)).join(",")}]`;
		assert.equal((await post(url, lists, as("token-a"))).status, 200, "every slot is free again");
	});
	test("all logins of one user share that user's slots", async () => {
		slow();
		callers["token-a2"] = "user-a";
		clientIds["token-a2"] = "another-client";
		const url = await serve(null);
		for (let i = 0; i < 32; i++) void post(url, callExec("x", i), as(i % 2 ? "token-a" : "token-a2")).then((r) => r.text()).catch(() => {});
		await until(() => api.of("Run").length === 32);
		assert.equal(await listStatus(url, "token-a2"), 429);
		assert.equal(await listStatus(url, "token-b"), 200);
	});
	test("cached sandbox credentials are never shared between callers", async () => {
		api.handlers.CreateSessionCredential = (b, req) => {
			const { sub } = JSON.parse(Buffer.from(req.headers.authorization.split(".")[1], "base64url"));
			if (sub !== "user-a") throw err(404, "not_found", "session not found");
			return { credential: { credential: api.validCert }, dataPlaneEndpoint: api.url };
		};
		const url = await serve(null);
		const read = async (t) => (await post(url, rpc("tools/call", { name: "tenki_list_files", arguments: { session_id: SID } }), as(t))).text();
		assert.doesNotMatch(await read("token-a"), /isError/);
		assert.match(await read("token-b"), /session not found/);
	});
});
