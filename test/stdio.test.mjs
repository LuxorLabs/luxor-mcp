/** The local server as a process: what happens to running calls when its client goes away. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { FakeApi } from "./fake-api.mjs";

const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const frame = (m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`;
const call = (id, name, args = {}) => frame({ id, method: "tools/call", params: { name, arguments: args } });
const HELLO = frame({ id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + frame({ method: "notifications/initialized" });

describe("stdio shutdown", () => {
	let api;
	before(async () => (api = await FakeApi.start()));
	after(() => api.stop());
	beforeEach(() => {
		api.calls.length = 0;
		api.handlers = {};
	});
	function start(t) {
		const child = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, LUXOR_API_KEY: "lx_test", LUXOR_API_ENDPOINT: api.url }, stdio: ["pipe", "pipe", "ignore"] });
		t.after(() => child.kill("SIGKILL"));
		let out = "";
		child.stdout.on("data", (d) => (out += d));
		return { child, exit: once(child, "exit"), answers: () => out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).id) };
	}
	const reached = async (method) => {
		while (!api.of(method).length) await sleep(10);
	};

	test("requests piped in before the end of input are answered", async (t) => {
		const s = start(t);
		s.child.stdin.end(HELLO + call(1, "tenki_whoami") + call(2, "tenki_list_sandboxes"));
		assert.deepEqual(await s.exit, [0, null]);
		assert.deepEqual(s.answers().sort(), [0, 1, 2]);
	});
	test("the end of input lets a running call finish and clean up", async (t) => {
		const s = start(t);
		s.child.stdin.write(HELLO + call(1, "tenki_run_code", { language: "shell", code: "sleep 1; echo hi" }));
		await reached("Run");
		s.child.stdin.end();
		await s.exit;
		assert.ok(s.answers().includes(1));
		assert.equal(api.of("TerminateSession").length, 1);
	});
	for (const [phase, handlers, code = "sleep 30"] of [
		["Run", { Run: () => sleep(8000, { exitCode: 0 }, { ref: false }) }],
		["WriteFile", { WriteFile: () => sleep(8000, {}, { ref: false }) }, `sleep 30 # ${"x".repeat(200_000)}`],
		["GetSession", { CreateSession: () => ({ session: { id: "s", state: "SESSION_STATE_CREATING" } }), GetSession: () => ({ session: { id: "s", state: "SESSION_STATE_CREATING" } }), TerminateSession: () => ({}) }],
	]) {
		test(`a signal during ${phase} still terminates the throwaway sandbox, at once`, async (t) => {
			api.handlers = handlers;
			const s = start(t);
			s.child.stdin.write(HELLO + call(1, "tenki_run_code", { language: "shell", code }));
			await reached(phase);
			const signalled = performance.now();
			s.child.kill("SIGTERM");
			await s.exit;
			assert.equal(api.of("TerminateSession").length, 1);
			assert.ok(performance.now() - signalled < 3000);
		});
	}
});
