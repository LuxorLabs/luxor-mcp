/**
 * The contract of the tool surface, checked against whatever tools/list returns
 * in every mode, so a new tool or toolset is covered without editing this file.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { TOOLS } from "../dist/catalog.js";
import { settle, TenkiClient } from "../dist/client.js";
import { exposureFromEnv } from "../dist/exposure.js";
import { REMOVED_TOOLS } from "../dist/removed.js";
import { createServer } from "../dist/server.js";
import { TOOLSET_NAMES } from "../dist/tool.js";
import { canonicalName } from "../dist/toolNames.js";
import { err, FakeApi, json, text } from "./fake-api.mjs";

process.env.LUXOR_MCP_AUDIT = "0";
const V04 = JSON.parse(fs.readFileSync(new URL("fixtures/v0.4-tools.json", import.meta.url), "utf8"));
const UUID = "00000000-0000-4000-8000-000000000001";
const none = new Set();
const config = (extra = {}) => ({ readOnly: false, disabled: none, credentialed: true, ...extra });

const MODES = {
	default: config(),
	"default, read-only": config({ readOnly: true }),
	all: config({ toolsets: TOOLSET_NAMES }),
	"all, read-only": config({ toolsets: TOOLSET_NAMES, readOnly: true }),
	...Object.fromEntries(TOOLSET_NAMES.map((t) => [`only ${t}`, config({ toolsets: [t] })])),
	...Object.fromEntries(TOOLSET_NAMES.map((t) => [`only ${t}, read-only`, config({ toolsets: [t], readOnly: true })])),
	"core,git": config({ toolsets: ["core", "git"] }),
	"no credential": config({ credentialed: false }),
};

/** Requests that change nothing. Everything else must come from a tool that says it writes. */
const READ_RPC = /^(Get|List|WhoAmI$|Stat$|ReadFile$|ResolvePreviewToken$|CreateSessionCredential$)/;
const isRead = (c) => READ_RPC.test(c.method) || (c.method === "GitOperation" && ["diff", "log"].includes(c.body.operation));

/** Arguments a generator cannot guess: values with a meaning, and either/or pairs. */
const SAMPLES = {
	session_id: UUID,
	session_ids: [UUID],
	path: "note.txt",
	from: "note.txt",
	to: "moved.txt",
	command: "echo",
	code: "true",
	slug: "my-app",
	public_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAItest test@example",
	tags: ["a"],
	allow_domains: ["example.com"],
	ref: "main",
	repo: "https://example.com/r.git",
	setup_script: "true",
	builder_spec: undefined,
};
const EXTRA = {
	luxor_get_preview_url: { slug: "my-app" },
	luxor_update_sandbox: { name: "n" },
	luxor_update_snapshot: { name: "n" },
	luxor_update_volume: { name: "n" },
	luxor_update_template: { name: "n" },
	luxor_create_template: { setup_script: "true" },
	luxor_terminate_sandbox: { session_id: UUID },
	luxor_make_dir: { path: "new-dir" },
	luxor_create_egress_policy: { name: "allow-example", allow_domains: ["example.com"] },
	luxor_update_egress_policy: { allow_domains: ["example.com"] },
	luxor_list_template_builds: { template_id: UUID },
	luxor_git_diff: { directory: "r" },
};
function sample(key, schema) {
	if (SAMPLES[key] !== undefined) return SAMPLES[key];
	if (schema.enum) return schema.enum[0];
	if (schema.type === "integer" || schema.type === "number") return Math.max(schema.minimum ?? 1, 1);
	if (schema.type === "boolean") return true;
	if (schema.type === "array") return [sample("", schema.items ?? {})];
	if (schema.type === "object") return {};
	return UUID;
}
const argsFor = (tool) => ({
	...Object.fromEntries((tool.inputSchema.required ?? []).map((k) => [k, sample(k, tool.inputSchema.properties[k])])),
	...EXTRA[tool.name],
});

async function connect(api, exposure) {
	const luxor = exposure.credentialed ? new TenkiClient("lx_test", api.url) : null;
	const server = createServer(luxor, { exposure });
	const [a, b] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "surface", version: "1" });
	await Promise.all([server.connect(b), client.connect(a)]);
	return { client, tools: (await client.listTools()).tools, instructions: client.getInstructions() ?? "" };
}

/** Rough and deterministic; the real tokenizers land within 15% of it on this JSON. */
const tokens = (v) => Math.ceil(JSON.stringify(v).length / 4);
const mentioned = (s) => [...new Set(String(s).match(/\b(?:tenki|luxor)_[a-z_]*[a-z]\b/g) ?? [])];

let api;
before(async () => (api = await FakeApi.start()));
after(() => api.stop());
beforeEach(() => {
	api.calls.length = 0;
	api.sessions.clear();
	api.addSession();
	fs.writeFileSync(`${api.home}/note.txt`, "hello");
});

for (const [mode, exposure] of Object.entries(MODES)) {
	describe(mode, () => {
		let client, tools, instructions;
		before(async () => ({ client, tools, instructions } = await connect(api, exposure)));
		after(() => client.close());

		test("schemas are flat, strict and described", () => {
			for (const t of tools) {
				assert.equal(t.inputSchema.type, "object", t.name);
				assert.equal(t.inputSchema.additionalProperties, false, t.name);
				for (const k of ["anyOf", "oneOf", "allOf"]) assert.equal(k in t.inputSchema, false, `${t.name} has ${k} at its root`);
				assert.match(t.name, /^luxor_[a-z]+(_[a-z0-9]+)*$/);
				assert.ok(t.title && t.annotations.title === t.title, t.name);
				assert.ok(t.description.length <= 250, `${t.name}: ${t.description.length} characters`);
				for (const [k, p] of Object.entries(t.inputSchema.properties)) {
					assert.ok(p.description?.trim(), `${t.name}.${k} has no description`);
					assert.ok(p.description.length <= 300, `${t.name}.${k}: ${p.description.length} characters`);
				}
			}
			assert.equal(new Set(tools.map((t) => t.title)).size, tools.length);
		});

		test("no argument asks the model for a secret", () => {
			for (const t of tools) {
				const names = JSON.stringify(t.inputSchema).match(/"[a-z_]*(?:password|auth_key|private_key|api_key|setup_secrets|secret_value)[a-z_]*":/g);
				assert.equal(names, null, `${t.name}: ${names}`);
			}
		});

		test("texts name only tools this caller can see", () => {
			const seen = new Set(tools.map((t) => t.name));
			const stray = [...tools, instructions].flatMap((t) => mentioned(typeof t === "string" ? t : JSON.stringify(t)).filter((n) => !seen.has(n)).map((n) => `${t.name ?? "instructions"} → ${n}`));
			assert.deepEqual(stray, []);
		});

		test("read-only means read-only", () => {
			if (exposure.readOnly) assert.deepEqual(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name), []);
		});

		test("every listed tool works and does only what its annotations say", async () => {
			for (const t of tools) {
				api.calls.length = 0;
				api.sessions.get(UUID).state = "SESSION_STATE_RUNNING";
				fs.writeFileSync(`${api.home}/note.txt`, "hello");
				const r = await client.callTool({ name: t.name, arguments: argsFor(t) });
				await settle();
				assert.notEqual(r.isError, true, `${t.name}: ${text(r)}`);
				assert.doesNotMatch(text(r), /host-internal|registryRef/, `${t.name} returns platform internals`);
				if (exposure.credentialed) assert.ok(api.calls.length, `${t.name} called nothing`);
				if (t.annotations.readOnlyHint) assert.deepEqual(api.calls.filter((c) => !isRead(c)).map((c) => c.method), [], `${t.name} says it only reads`);
			}
		});

		test("an unknown argument fails before anything is sent", async () => {
			api.calls.length = 0;
			for (const t of tools) {
				const r = await client.callTool({ name: t.name, arguments: { ...argsFor(t), sesion_id: "x" } });
				assert.equal(r.isError, true, t.name);
				assert.match(text(r), /sesion_id/, t.name);
			}
			assert.deepEqual(api.methods(), []);
		});

		test("a tool outside this mode is refused before anything is sent", async () => {
			api.calls.length = 0;
			const seen = new Set(tools.map((t) => t.name));
			const strict = exposure.toolsets && exposure.toolsets.length < TOOLSET_NAMES.length;
			for (const def of TOOLS) {
				const allowed = seen.has(def.name) || def.name === "luxor_auth_status";
				const refused = !allowed && (strict || !exposure.credentialed || (exposure.readOnly && def.kind !== "read"));
				if (!refused) continue;
				const r = await client.callTool({ name: def.name, arguments: {} });
				assert.equal(r.isError, true, def.name);
				assert.match(text(r), /read-only|toolset|credential/i, `${def.name}: ${text(r)}`);
			}
			assert.deepEqual(api.methods(), []);
		});
	});
}

describe("size", () => {
	test("the default list stays small", async () => {
		const { client, tools, instructions } = await connect(api, MODES.default);
		assert.ok(tools.length < 25, `${tools.length} tools`);
		assert.ok(tokens(tools) < 6000, `${tokens(tools)} tokens`);
		assert.ok(tokens(instructions) < 400, `${tokens(instructions)} tokens of instructions`);
		await client.close();
	});
});

describe("clients built for 0.4", () => {
	for (const mode of ["default", "all"]) {
		test(`every 0.4 tool and argument is still accepted, or names its replacement (${mode})`, async () => {
			const { exposureFor } = await import("../dist/exposure.js");
			const exposure = exposureFor(MODES[mode]);
			for (const [name, old] of Object.entries(V04)) {
				const tool = exposure.resolve(name);
				const current = canonicalName(name);
				if (REMOVED_TOOLS.has(current)) {
					const { tool: other, how } = REMOVED_TOOLS.get(current);
					assert.equal(tool, `${current} no longer exists. Use ${other} ${how}.`);
					const { shape } = exposure.resolve(other).input;
					assert.ok(Object.keys(shape).some((arg) => how.includes(arg)), `${other} has no such argument: ${how}`);
					continue;
				}
				assert.equal(typeof tool, "object", `${name}: ${tool}`);
				const shape = tool.input.shape;
				assert.deepEqual(old.args.filter((a) => !(a in shape)), [], `${name} lost arguments`);
				const required = Object.keys(shape).filter((k) => !shape[k].safeParse(undefined).success);
				assert.deepEqual(required.filter((k) => !old.required.includes(k)), [], `${name} requires more than before`);
			}
		});
	}
	test("the old tenki_ spelling of a tool works too", async () => {
		const { client } = await connect(api, MODES.default);
		assert.notEqual((await client.callTool({ name: "tenki_whoami", arguments: {} })).isError, true);
		await client.close();
	});
});

describe("denylist", () => {
	test("a disabled tool is neither listed nor callable under any name", async () => {
		const { client, tools } = await connect(api, config({ disabled: new Set(["luxor_exec"]) }));
		assert.ok(!tools.some((t) => t.name === "luxor_exec"));
		for (const name of ["tenki_exec", "luxor_exec"]) assert.match(text(await client.callTool({ name, arguments: { session_id: UUID, command: "id" } })), /disabled/);
		assert.deepEqual(api.methods(), []);
		await client.close();
	});
	test("a tool that was replaced is disabled together with its replacement", async () => {
		const legacy = TOOLS.filter((t) => t.toolset === "legacy");
		assert.deepEqual(legacy.filter((t) => !TOOLS.some((n) => n.name === t.supersededBy)).map((t) => t.name), []);
		for (const t of legacy) {
			const { client } = await connect(api, config({ disabled: new Set([t.supersededBy]) }));
			assert.match(text(await client.callTool({ name: t.name, arguments: {} })), /disabled on this server/, t.name);
			await client.close();
		}
	});
	test("disabling a removed tool still disables what took over its job, without a warning", async () => {
		const { exposureFor, exposureFromEnv } = await import("../dist/exposure.js");
		process.env.LUXOR_MCP_DISABLED_TOOLS = "tenki_resize_volume,luxor_extend_sandbox";
		const warnings = [];
		const original = console.error;
		console.error = (m) => warnings.push(m);
		try {
			const exposure = exposureFor(exposureFromEnv(true));
			assert.match(exposure.resolve("luxor_update_volume").unavailable.get("size_bytes"), /disabled/);
			assert.match(exposure.resolve("luxor_update_sandbox").unavailable.get("additional_duration_seconds"), /disabled/);
			assert.deepEqual(warnings, []);
		} finally {
			console.error = original;
			delete process.env.LUXOR_MCP_DISABLED_TOOLS;
		}
	});
	test("the list may be separated by commas, spaces, semicolons or newlines", async () => {
		const { exposureFromEnv } = await import("../dist/exposure.js");
		process.env.LUXOR_MCP_DISABLED_TOOLS = "tenki_exec tenki_run_code;luxor_write_file,\n tenki_fork_sandbox";
		try {
			assert.deepEqual([...exposureFromEnv(true).disabled].sort(), ["luxor_exec", "luxor_fork_sandbox", "luxor_run_code", "luxor_write_file"]);
		} finally {
			delete process.env.LUXOR_MCP_DISABLED_TOOLS;
		}
	});
	test("an argument that does a disabled tool's job is refused as well", async () => {
		const gated = TOOLS.flatMap((t) => Object.entries(t.gates ?? {}).flatMap(([arg, g]) => [g.replaces ?? []].flat().map((r) => [t.name, arg, r])));
		assert.ok(gated.length > 0);
		for (const [name, arg, replaces] of gated) {
			const { client, tools } = await connect(api, config({ toolsets: TOOLSET_NAMES, disabled: new Set([replaces]) }));
			const listed = tools.find((t) => t.name === name);
			if (listed) assert.equal(arg in listed.inputSchema.properties, false, `${name}.${arg} is advertised`);
			const r = await client.callTool({ name, arguments: { ...(listed ? argsFor(listed) : {}), [arg]: sample(arg, { type: "integer" }) } });
			assert.match(text(r), /disabled on this server/, `${name}.${arg}`);
			await client.close();
		}
		assert.deepEqual(api.methods(), []);
	});
});

describe("the call log", () => {
	const logged = async (t, setting) => {
		const saved = process.env.LUXOR_MCP_AUDIT;
		t.after(() => (process.env.LUXOR_MCP_AUDIT = saved));
		if (setting === undefined) delete process.env.LUXOR_MCP_AUDIT;
		else process.env.LUXOR_MCP_AUDIT = setting;
		const api = await FakeApi.start();
		t.after(() => api.stop());
		const lines = [];
		t.mock.method(console, "error", (line) => lines.push(String(line)));
		const { client } = await connect(api, config());
		await client.callTool({ name: "luxor_exec", arguments: { session_id: api.addSession(), command: "echo s3cret" } });
		return lines.filter((l) => l.includes("audit]")).join("\n");
	};
	for (const setting of [undefined, "", "0", "false"]) test(`is off for ${JSON.stringify(setting)}`, async (t) => assert.equal(await logged(t, setting), ""));
	// A setting that cannot be read gets the stricter reading. Names only, never values.
	for (const setting of ["1", "yes please"]) test(`is on for ${JSON.stringify(setting)}`, async (t) => {
		const log = await logged(t, setting);
		assert.match(log, /luxor_exec args=\[session_id,command\]/);
		assert.doesNotMatch(log, /s3cret/);
	});
	test("a setting that cannot be read is reported at startup, once", (t) => {
		const saved = { ...process.env };
		t.after(() => Object.assign(process.env, saved));
		const error = t.mock.method(console, "error", () => {});
		for (const [setting, reports] of [["1", 0], ["o n", 1], ["o n", 1]]) {
			process.env.LUXOR_MCP_AUDIT = setting;
			exposureFromEnv(true);
			assert.equal(error.mock.callCount(), reports);
		}
		assert.match(error.mock.calls[0].arguments[0], /MCP_AUDIT="o n" is not a boolean, so tool calls are logged/);
	});
});

describe("Tailscale at boot", () => {
	const create = async (t, toolsets, tailnet) => {
		const api = await FakeApi.start();
		t.after(() => api.stop());
		const { client } = await connect(api, config(toolsets ? { toolsets } : {}));
		return { r: await client.callTool({ name: "luxor_create_sandbox", arguments: { tailnet } }), sent: api.of("CreateSession").length };
	};
	test("takes a raw auth key unless toolsets are chosen, when only what is listed is accepted", async (t) => {
		assert.equal((await create(t, undefined, { auth_key: "tskey-x" })).sent, 1);
		assert.equal((await create(t, TOOLSET_NAMES, { auth_key: "tskey-x" })).sent, 1);
		const { r, sent } = await create(t, ["core", "network"], { auth_key: "tskey-x" });
		assert.deepEqual([r.isError, sent], [true, 0]);
		assert.match(text(r), /auth_key/);
	});
	test("takes a saved connection either way", async (t) => {
		for (const toolsets of [undefined, ["core", "network"]]) assert.equal((await create(t, toolsets, { connection_id: UUID })).sent, 1);
	});
});

describe("errors help the caller recover", () => {
	let client;
	before(async () => ({ client } = await connect(api, MODES.default)));
	after(() => client.close());
	const failing = async (name, args) => {
		const r = await client.callTool({ name, arguments: args });
		assert.equal(r.isError, true);
		return text(r);
	};
	test("a misspelt argument gets the right one", async () => {
		for (const [typed, want] of [["timeout", "timeout_seconds"], ["sessionId", "session_id"], ["max_bytes", "max_output_bytes"], ["comand", "command"], ["working_dir", ""]]) {
			const m = await failing("luxor_exec", { session_id: UUID, command: "id", [typed]: 1 });
			assert.match(m, want ? new RegExp(`did you mean "${want}"`) : /Accepted: /, `${typed}: ${m}`);
		}
	});
	test("a missing sandbox points at the list", async () => {
		assert.match(await failing("luxor_get_sandbox", { session_id: "11111111-1111-4111-8111-111111111111" }), /luxor_list_sandboxes/);
	});
	test("thousands of unknown arguments are refused quickly", async () => {
		const junk = Object.fromEntries(Array.from({ length: 80_000 }, (_, i) => [`k_${i}`, 1]));
		const started = performance.now();
		assert.ok((await failing("luxor_create_sandbox", junk)).length < 20_000);
		assert.ok(performance.now() - started < 1000, `${performance.now() - started}ms`);
	});
	test("a hint fits what failed", async () => {
		const failWith = async (method, code, message, name, args) => {
			api.handlers[method] = () => {
				throw err(400, code, message);
			};
			try {
				return await failing(name, args);
			} finally {
				delete api.handlers[method];
			}
		};
		const create = (code, message) => failWith("CreateSession", code, message, "luxor_create_sandbox", {});
		assert.match(await create("not_found", "snapshot not found"), /luxor_list_snapshots/);
		assert.doesNotMatch(await create("not_found", "snapshot not found"), /luxor_list_sandboxes/);
		assert.doesNotMatch(await create("not_found", "template not found"), /luxor_list_/);
		assert.match(await create("resource_exhausted", "concurrent vCPU limit reached"), /luxor_get_workspace_usage/);
		assert.doesNotMatch(await create("resource_exhausted", "spending limit reached"), /luxor_get_workspace_usage/);
		assert.match(await failWith("ReadFile", "resource_exhausted", "file too large", "luxor_read_file", { session_id: UUID, path: "a" }), /luxor_exec, e\.g\. head/);
	});
	test("an unknown tool lists the available ones", async () => {
		assert.match(await failing("luxor_nope", {}), /luxor_exec/);
	});
	test("a hidden control character in output cannot reach the transcript raw", async () => {
		const r = await client.callTool({ name: "luxor_exec", arguments: { session_id: UUID, command: "printf 'a\\033[2J\\342\\200\\256b'" } });
		assert.equal(r.structuredContent.stdout, "a\u001b[2J\u202eb");
		assert.match(text(r), /a\\u001b\[2J\\u202eb/);
	});
});

describe("combined tools", () => {
	let client;
	const old = Date.parse("2026-01-01T00:00:00Z");
	before(async () => ({ client } = await connect(api, MODES.all)));
	after(() => client.close());
	const call = (name, args) => client.callTool({ name, arguments: args });
	const list = async (args) => json(await call("luxor_list_sandboxes", args));
	const withSessions = (n, make) => {
		const sessions = Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, name: `s-${i}`, state: "SESSION_STATE_RUNNING", createdAt: new Date(old - i * 1000).toISOString(), ...make?.(i) }));
		api.handlers.ListSessions = (b) => ({ sessions: sessions.slice(0, b.pageSize) });
		api.calls.length = 0;
	};
	afterEach(() => (api.handlers = {}));

	test("searching, filtering and sorting stay within the caller's own sandboxes", async () => {
		withSessions(60, (i) => ({ cpuCores: i % 7, state: i % 2 ? "SESSION_STATE_PAUSED" : "SESSION_STATE_RUNNING", ...(i === 33 ? { snapshotId: "SNAP-Q" } : {}) }));
		for (const scope of [{}, { scope: "mine" }]) {
			assert.deepEqual((await list({ ...scope, search: " s-59 " })).sessions.map((s) => s.id), ["id-59"]);
			assert.deepEqual((await list({ ...scope, search: "snap-q" })).sessions.map((s) => s.id), ["id-33"]);
			const paused = await list({ ...scope, states: ["PAUSED"], sort_by: "CPU_CORES", sort_desc: true, page_size: 3 });
			assert.deepEqual(paused.sessions.map((s) => s.cpuCores), [6, 6, 6]);
			assert.match(paused.note, /Showing 3 of 30/);
			assert.equal((await list({ ...scope, sort_desc: false, page_size: 1 })).sessions[0].id, "id-59");
		}
		assert.equal(api.of("ListWorkspaceSandboxes").length, 0);
	});
	test("a list says when it may not be complete, and only then", async () => {
		withSessions(150);
		assert.match((await list({})).note, /newest 20.*page_size/);
		assert.match((await list({ page_size: 100 })).note, /newest 100.*scope: workspace/);
		assert.match((await list({ search: "s-149" })).note, /newest 100/);
		withSessions(19);
		assert.equal((await list({})).note, undefined);
		assert.equal((await list({ search: "s-1" })).note, undefined);
	});
	test("asking for terminated sandboxes includes them", async () => {
		await list({ states: ["TERMINATED"] });
		assert.equal(api.last("ListSessions").includeTerminated, true);
		await list({ states: ["TERMINATED"], scope: "workspace" });
		assert.equal(api.last("ListWorkspaceSandboxes").includeTerminated, true);
	});
	test("what only the workspace list can do goes there, unless that contradicts the scope", async () => {
		for (const args of [{ page_token: "t" }, { include_facets: true }, { workspace_id: "w" }]) {
			api.calls.length = 0;
			await list(args);
			assert.ok(api.of("ListWorkspaceSandboxes").length, JSON.stringify(args));
			assert.match(text(await call("luxor_list_sandboxes", { ...args, scope: "mine" })), /needs scope: workspace/);
		}
	});
	test("a workspace-wide list cannot be reached when the tool for it is disabled", async () => {
		const { client: c } = await connect(api, config({ disabled: new Set(["luxor_list_workspace_sandboxes"]) }));
		api.calls.length = 0;
		for (const args of [{ scope: "workspace" }, { page_token: "t" }, { include_facets: true }, { workspace_id: "w" }, { sort_by: "SNAPSHOT_STORAGE" }]) {
			assert.equal((await c.callTool({ name: "luxor_list_sandboxes", arguments: args })).isError, true, JSON.stringify(args));
		}
		assert.deepEqual(api.methods(), []);
		await c.close();
	});
	test("a failed metrics lookup does not hide the sandbox", async () => {
		api.handlers.GetSessionMetrics = () => {
			throw err(400, "unavailable", "metrics store down");
		};
		const r = json(await call("luxor_get_sandbox", { session_id: UUID, metrics_window_seconds: 60 }));
		assert.equal(r.session.id, UUID);
		assert.match(r.metricsError, /metrics store down/);
	});
	test("an update that fails halfway says what was applied", async () => {
		const refuse = () => {
			throw err(400, "failed_precondition", "no");
		};
		api.handlers = { ExtendSession: refuse, UpdateVolume: refuse };
		const [extend, both, volume, volumeName] = await Promise.all([
			call("luxor_update_sandbox", { session_id: UUID, additional_duration_seconds: 60 }),
			call("luxor_update_sandbox", { session_id: UUID, additional_duration_seconds: 60, name: "n" }),
			call("luxor_update_volume", { volume_id: "v", size_bytes: 2_097_152, name: "n" }),
			call("luxor_update_volume", { volume_id: "v", name: "n" }),
		]);
		assert.doesNotMatch(text(extend), /were applied/);
		assert.match(text(both), /other changes were applied/);
		assert.match(text(volume), /was resized/);
		assert.doesNotMatch(text(volumeName), /was resized/);
	});
});
