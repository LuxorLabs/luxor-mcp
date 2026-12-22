/** Exec end to end against a real shell. Every case runs under every POSIX shell on this machine. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { settle, TenkiClient } from "../dist/client.js";
import { FakeApi, err } from "./fake-api.mjs";

const which = (bin) => {
	try {
		return execFileSync("which", [bin], { encoding: "utf8" }).trim();
	} catch {
		return undefined;
	}
};
const shells = Object.fromEntries(["sh", "dash", "bash"].map((s) => [s, which(s)]).filter(([, p]) => p));
const hasTimeout = Boolean(which("timeout"));
// It signals the command alone, not its process group.
const busyboxTimeout = hasTimeout && fs.realpathSync(which("timeout")).endsWith("busybox");
const captureFiles = (home) => fs.readdirSync(home).filter((f) => f.startsWith(".mcp-exec"));

/** A PATH holding only the named tools, plus replacements given as script text. */
function toolbox(dir, names, scripts = {}) {
	const bin = fs.mkdtempSync(path.join(dir, "bin-"));
	for (const n of names) fs.symlinkSync(which(n), path.join(bin, n));
	for (const [n, body] of Object.entries(scripts)) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return bin;
}

for (const [name, shell] of Object.entries(shells)) {
	describe(`exec under ${name}`, () => {
		let api, client, sid;
		before(async () => {
			api = await FakeApi.start();
			api.shell = shell;
			sid = api.addSession();
			client = new TenkiClient("lx_test", api.url);
		});
		after(() => api.stop());
		beforeEach(() => (api.calls.length = 0));
		const run = (command, opts) => client.execCaptured(sid, command, opts);
		const left = async () => (await settle(), captureFiles(api.home));

		test("returns both streams and the exit code, and leaves no files", async () => {
			const r = await run("sh", { args: ["-c", "echo out; echo err >&2; exit 3"] });
			assert.deepEqual(r, { exitCode: 3, ok: false, stdout: "out\n", stderr: "err\n" });
			assert.deepEqual(await left(), []);
		});
		test("leaves no files when a stream is empty either", async () => {
			for (const command of ["true", "echo out", "echo err >&2"]) await run(command);
			assert.deepEqual(await left(), []);
		});
		test("costs one command and one file read before it answers", async () => {
			await run("true");
			assert.deepEqual(api.methods().filter((m) => !["Remove", "CreateSessionCredential"].includes(m)), ["ExecuteCommand", "ReadFile"]);
		});
		test("a command line without args runs as shell", async () => {
			fs.writeFileSync(path.join(api.home, "a b.txt"), "x");
			assert.equal((await run("ls 'a b.txt' | tr a-z A-Z && echo $((1+2))")).stdout, "A B.TXT\n3\n");
		});
		test("a lone command name is not reinterpreted", async () => {
			assert.equal((await run("pwd")).stdout.trim(), api.home);
		});
		test("args are never interpreted", async () => {
			const args = ["%s|", "$(touch pwned)", "`id`", "'; touch pwned; '", "a\nb", "--", "é"];
			assert.equal((await run("printf", { args })).stdout, args.slice(1).map((a) => `${a}|`).join(""));
			assert.equal(fs.existsSync(path.join(api.home, "pwned")), false);
		});
		test("an unknown command with args fails with the shell's 127", async () => {
			const r = await run("no-such-binary", { args: ["x"] });
			assert.equal(r.exitCode, 127);
			assert.match(r.stderr, /not found/);
		});
		test("cwd applies, with odd characters", async () => {
			const dir = path.join(api.home, "it's a $dir ");
			fs.mkdirSync(dir, { recursive: true });
			assert.equal((await run("pwd", { cwd: dir })).stdout, `${dir}\n`);
		});
		test("a cwd that looks like an option is a path, and a missing one says so", async () => {
			for (const cwd of ["-L", "/no/such/dir"]) {
				const r = await run("echo", { args: ["ran"], cwd });
				assert.equal(r.ok, false);
				assert.equal(r.stdout, "");
				assert.match(r.stderr, /cd/);
			}
		});
		test("env reaches the command", async () => {
			assert.equal((await run("echo $GREETING", { env: { GREETING: "hi there" } })).stdout, "hi there\n");
		});
		test("wrapper variables do not leak into the command", async () => {
			assert.equal((await run("sh", { args: ["-c", "env | grep -c _lx_"] })).stdout.trim(), "0");
		});
		test("large output keeps its head and tail and the full file", async () => {
			const r = await run("seq 1 100000", { maxOutputBytes: 2048 });
			assert.equal(r.ok, true);
			assert.equal(r.stdoutTruncated, true);
			assert.ok(r.stdout.startsWith("1\n2\n") && r.stdout.endsWith("99999\n100000\n"));
			assert.ok(Buffer.byteLength(r.stdout) < 2048 + 300);
			assert.match(r.stdout, /bytes omitted; full output in the sandbox at .*\.out/);
			assert.equal(fs.readFileSync(r.stdoutPath, "utf8").trim().split("\n").length, 100000);
			fs.rmSync(r.stdoutPath);
		});
		test("output exactly at the cap is whole", async () => {
			const r = await run("head -c 2048 /dev/zero | tr '\\0' x", { maxOutputBytes: 2048 });
			assert.equal(r.stdout, "x".repeat(2048));
			assert.equal(r.stdoutTruncated, undefined);
		});
		test("a cut never splits a character", async () => {
			for (const pad of ["", "a", "ab"]) {
				const r = await run("sh", { args: ["-c", `printf '${pad}'; yes '€' | head -c 9000`], maxOutputBytes: 1024 });
				assert.equal(r.stdout.includes("\ufffd"), false);
				fs.rmSync(r.stdoutPath);
			}
		});
		test("a timeout is reported and keeps what was printed", { skip: !hasTimeout }, async () => {
			const r = await run("echo before; sleep 20; echo after", { timeoutSeconds: 1 });
			assert.equal(r.timedOut, true);
			assert.equal(r.ok, false);
			assert.equal(r.stdout, "before\n");
		});
		test("a timeout also stops what the command started", { skip: !hasTimeout || busyboxTimeout }, async () => {
			await run("(sleep 2; touch survivor) & wait", { timeoutSeconds: 1 });
			await sleep(1800);
			assert.equal(fs.existsSync(path.join(api.home, "survivor")), false);
		});
		test("exit 124 without a timeout is not called one", async () => {
			const r = await run("exit 124", { timeoutSeconds: 30 });
			assert.equal(r.exitCode, 124);
			assert.equal(r.timedOut, undefined);
		});
		test("a background process does not hold the call", async () => {
			const t0 = performance.now();
			const r = await run("sleep 5 & echo started");
			assert.equal(r.stdout, "started\n");
			assert.ok(performance.now() - t0 < 3000);
		});
		test("stdin is empty, not inherited", async () => {
			assert.equal((await run("cat; echo done")).stdout, "done\n");
		});
	});
}

describe("exec in awkward sandboxes", () => {
	let api, client, sid;
	before(async () => {
		api = await FakeApi.start();
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	after(() => api.stop());
	const TOOLS = ["sh", "date", "wc", "head", "tail", "rm", "seq", "sleep", "cat"];

	test("the command is absent from the wrapper's own arguments", async () => {
		// Otherwise `pkill -f dev-server` kills the wrapper that runs it.
		await client.execCaptured(sid, "true", { args: ["needle-in-argv"], cwd: "." });
		const { args } = api.last("ExecuteCommand");
		assert.equal(JSON.stringify(args).includes("needle-in-argv"), false);
	});
	test("the carrier variable is not passed on", async () => {
		assert.equal((await client.execCaptured(sid, "env")).stdout.includes("_LUXOR_EXEC"), false);
	});
	test("a command that deletes the capture files keeps its real exit code", async () => {
		const r = await client.execCaptured(sid, "mkdir moved; mv /home/tenki/.mcp-exec-* moved; exit 0");
		assert.equal(r.exitCode, 0);
		assert.equal(r.ok, false);
		assert.ok(r.captureError);
	});
	test("output survives when the result cannot be written", async (t) => {
		t.after(() => (api.path = undefined));
		api.path = toolbox(api.home, TOOLS.filter((n) => n !== "head"), { head: "echo 'No space left on device' >&2; exit 1" });
		const r = await client.execCaptured(sid, "echo kept; echo also >&2");
		assert.deepEqual([r.exitCode, r.ok, r.stdout, r.stderr], [0, true, "kept\n", "also\n"]);
		await settle();
		assert.deepEqual(captureFiles(api.home), []);
	});
	test("an image without the usual home directory keeps its files in the working directory", async (t) => {
		t.after(() => (api.homeExists = true));
		api.homeExists = false;
		assert.equal((await client.execCaptured(sid, "echo hi")).stdout, "hi\n");
		const r = await client.execCaptured(sid, "seq 1 100000");
		assert.equal(path.dirname(r.stdoutPath), api.home);
		fs.unlinkSync(r.stdoutPath);
		await settle();
		assert.deepEqual(captureFiles(api.home), []);
	});
	test("a minimal image without timeout or bash still works and still times out", async (t) => {
		t.after(() => (api.path = undefined));
		api.path = toolbox(api.home, TOOLS);
		assert.equal((await client.execCaptured(sid, "echo $((1+1))", { timeoutSeconds: 5 })).stdout, "2\n");
		const plan = client.execCaptured(sid, "echo before; sleep 30", { timeoutSeconds: 1 });
		const r = await plan;
		assert.equal(r.timedOut, true);
		assert.equal(r.stdout, "before\n");
	});
	test("a result file blown up by the sandbox is not pulled into memory", async (t) => {
		t.after(() => (api.handlers = {}));
		api.handlers.ReadFile = () => ({ content: "A".repeat(5_000_000) });
		const r = await client.execCaptured(sid, "true");
		assert.match(r.captureError, /more than the expected/);
		assert.equal(api.of("ReadFile").length > 0, true);
	});
	test("a file too large to read is asked for once", async (t) => {
		t.after(() => (api.handlers = {}));
		api.calls.length = 0;
		api.handlers.ReadFile = () => {
			throw err(429, "resource_exhausted", "file too large for a unary read");
		};
		await assert.rejects(client.readFileBytes(sid, "big"), /too large/);
		assert.equal(api.of("ReadFile").length, 1);
	});
	test("a malformed credential is not quoted back", async () => {
		await assert.rejects(new TenkiClient("lx_SECRET1\nSECRET2", api.url).control("WhoAmI"), (e) => /line break/.test(e.message) && !/SECRET/.test(e.message));
	});
});

describe("exec when the platform misbehaves", () => {
	let api, client, sid;
	beforeEach(async () => {
		api = await FakeApi.start();
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	const stop = () => api.stop();

	test("a command killed by the API deadline still returns its partial output", async (t) => {
		t.after(stop);
		api.handlers.ExecuteCommand = (body, _req, call) => {
			setTimeout(() => call.child.kill("SIGKILL"), 700);
			return api.execute(body, call).then(() => ({ execution: { exitCode: -1, status: "COMMAND_STATUS_TIMED_OUT" } }));
		};
		const r = await client.execCaptured(sid, "sh", { args: ["-c", "echo partial; sleep 3"] });
		assert.equal(r.timedOut, true);
		assert.equal(r.exitCode, -1);
		assert.equal(r.stdout, "partial\n");
	});
	test("an unreadable result is reported, not shown as empty success", async (t) => {
		t.after(stop);
		api.handlers.ReadFile = () => {
			throw err(500, "internal", "disk on fire");
		};
		const r = await client.execCaptured(sid, "echo", { args: ["hi"] });
		assert.equal(r.exitCode, 0);
		assert.equal(r.ok, false);
		assert.match(r.captureError, /disk on fire/);
	});
	test("a non-numeric exit code is a failure", async (t) => {
		t.after(stop);
		api.handlers.ExecuteCommand = async (body, _req, call) => (await api.execute(body, call), { execution: { exitCode: "wat" } });
		const r = await client.execCaptured(sid, "echo", { args: ["hi"] });
		assert.equal(r.exitCode, -1);
		assert.equal(r.ok, false);
		assert.equal(r.stdout, "hi\n");
	});
	test("a rejected certificate is replaced once", async (t) => {
		t.after(stop);
		await client.execCaptured(sid, "true");
		api.validCert = "cert-2";
		const r = await client.execCaptured(sid, "echo", { args: ["again"] });
		assert.equal(r.stdout, "again\n");
	});
});

describe("run_code", () => {
	let api, client;
	beforeEach(async () => {
		api = await FakeApi.start();
		client = new TenkiClient("lx_test", api.url);
	});
	const stop = () => api.stop();

	test("runs, then terminates without making the caller wait", async (t) => {
		t.after(stop);
		api.handlers.TerminateSession = async () => (await sleep(1500), {});
		const t0 = performance.now();
		const r = await client.runCode("shell", "echo $((40+2))");
		assert.equal(r.stdout, "42\n");
		assert.ok(performance.now() - t0 < 1400);
		await settle();
		assert.equal(api.of("TerminateSession").length, 1);
	});
	test("terminates when the code cannot be delivered", async (t) => {
		t.after(stop);
		api.handlers.WriteFile = () => {
			throw err(500, "internal", "no");
		};
		await assert.rejects(client.runCode("shell", "true"), /WriteFile failed/);
		await settle();
		assert.equal(api.of("TerminateSession").length, 1);
	});
	test("never points at files that die with the sandbox", async (t) => {
		t.after(stop);
		const r = await client.runCode("shell", "seq 1 50000", { maxOutputBytes: 1024 });
		assert.equal(r.stdoutTruncated, true);
		assert.equal(r.stdoutPath, undefined);
		assert.doesNotMatch(r.stdout, /mcp-exec/);
	});
	test("the sandbox outlives a long timeout", async (t) => {
		t.after(stop);
		await client.runCode("shell", "true", { timeoutSeconds: 3000 });
		assert.ok(Number.parseInt(api.last("CreateSession").maxDuration, 10) > 3000);
	});
});
