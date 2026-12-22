/** Exec end to end against a real shell. Every case runs under every POSIX shell on this machine, over both ways to run a command. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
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
/** How the fake answers HTTP/2, and what one command then costs. */
const PATHS = { Run: { streams: "h2", cost: ["Run"] }, ExecuteCommand: { streams: "h1", cost: ["ExecuteCommand", "ReadFile"] } };
const captureFiles = (home) => fs.readdirSync(home).filter((f) => f.startsWith(".mcp-exec"));

/** A PATH holding only the named tools, plus replacements given as script text. */
function toolbox(dir, names, scripts = {}) {
	const bin = fs.mkdtempSync(path.join(dir, "bin-"));
	for (const n of names) fs.symlinkSync(which(n), path.join(bin, n));
	for (const [n, body] of Object.entries(scripts)) fs.writeFileSync(path.join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	return bin;
}

for (const [name, shell] of Object.entries(shells)) for (const [way, { streams, cost }] of Object.entries(PATHS)) {
	describe(`exec under ${name} over ${way}`, () => {
		let api, client, sid;
		before(async () => {
			api = await FakeApi.start();
			api.shell = shell;
			api.streams = streams;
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
		test("costs no more requests than it must before it answers", async () => {
			await run("true");
			api.calls.length = 0;
			await run("echo out; echo err >&2");
			assert.deepEqual(api.methods().filter((m) => m !== "Remove"), cost);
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
			assert.equal((await run("cat; echo done", { timeoutSeconds: 5 })).stdout, "done\n");
		});
		test("the command is not in the arguments of the processes that run it", async () => {
			// Otherwise `pkill -f dev-server` kills the wrapper that runs it.
			// busybox's ps cannot look up one process.
			const [args, parent] = fs.existsSync("/proc/self") ? ["tr '\\0' ' ' </proc/$p/cmdline", "sed -n 's/^PPid:[^0-9]*//p' /proc/$p/status"] : ["ps -o args= -p $p", "ps -o ppid= -p $p | tr -d ' '"];
			const parents = `p=$PPID; while [ \${p:-1} -gt 1 ] && [ $p != ${process.pid} ]; do ${args}; p=$(${parent}); done`;
			const r = await run("sh", { args: ["-c", `: needle-in-argv; ${parents}`] });
			assert.match(r.stdout, /_lx_/);
			assert.doesNotMatch(r.stdout, /needle-in-argv/);
		});
		test("a file can be written ahead of the command", async () => {
			const text = "#!/bin/sh\n'$(touch pwned)' \\n é %s\n\n";
			const r = await run("cat", { args: ["main.txt"], file: { name: "main.txt", text } });
			assert.equal(r.stdout, text);
			assert.equal((await run("env", { file: { name: "main.txt", text } })).stdout.includes("_LUXOR_"), false);
		});
	});
}

for (const [way, { streams }] of Object.entries(PATHS)) describe(`exec in awkward sandboxes over ${way}`, () => {
	let api, client, sid;
	before(async () => {
		api = await FakeApi.start();
		api.streams = streams;
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	after(() => api.stop());
	const TOOLS = ["sh", "date", "wc", "head", "tail", "rm", "seq", "sleep", "cat"];

	test("the command is in the request's arguments, which is what the audit log keeps", async () => {
		await client.execCaptured(sid, "git", { args: ["clone", "--", "it's here"] });
		const sent = way === "Run" ? api.last("Run").cmd : api.last("ExecuteCommand").args;
		assert.deepEqual(sent.slice(-4), ["git", "clone", "--", "it's here"]);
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
		if (way === "ExecuteCommand") {
			// Only an exit code comes back here, and the file API cannot reach the working directory.
			const r = await client.execCaptured(sid, "echo hi");
			assert.deepEqual([r.exitCode, r.ok, r.stdout], [0, false, ""]);
			assert.match(r.captureError, /no such file/);
			for (const f of captureFiles(api.home)) fs.unlinkSync(path.join(api.home, f));
			return;
		}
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
});

describe("ExecuteCommand when the platform misbehaves", () => {
	let api, client, sid;
	beforeEach(async () => {
		api = await FakeApi.start();
		api.streams = "h1";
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
	test("a result file blown up by the sandbox is not pulled into memory", async (t) => {
		t.after(stop);
		api.handlers.ReadFile = () => ({ content: "A".repeat(5_000_000) });
		const r = await client.execCaptured(sid, "true");
		assert.match(r.captureError, /more than the expected/);
		assert.equal(api.of("ReadFile").length > 0, true);
	});
});

describe("Run when things go wrong", () => {
	let api, client, sid;
	beforeEach(async () => {
		api = await FakeApi.start();
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	const stop = () => api.stop();
	const ran = () => ["Run", "ExecuteCommand"].flatMap((m) => api.of(m)).filter((c) => c.child).length;

	for (const [code, name] of Object.entries({ unimplemented: "is not offered", failed_precondition: "refuses the sandbox's state", unauthenticated: "never accepts the certificate" })) {
		test(`falls back when the platform ${name}`, async (t) => {
			t.after(stop);
			api.handlers.Run = () => {
				throw err(200, code, "no");
			};
			assert.equal((await client.execCaptured(sid, "echo hi")).stdout, "hi\n");
			assert.equal(ran(), 1);
			assert.equal(api.of("Run").length, code === "unauthenticated" ? 2 : 1);
		});
	}
	for (const [http, message, headers] of [[404, "<html>"], [429, "<html>"], [503, "proxy capacity exhausted: streams", { "retry-after": "1" }], [503, "route state is initializing\n"]]) {
		test(`falls back when a gateway answers ${http} ${message.trim()}`, async (t) => {
			t.after(stop);
			api.handlers.Run = () => {
				throw { http, message, headers };
			};
			assert.equal((await client.execCaptured(sid, "echo hi")).stdout, "hi\n");
		});
	}
	test("falls back when nobody answers HTTP/2, and stops trying for a while", async (t) => {
		t.after(stop);
		api.streams = "silent";
		assert.equal((await client.execCaptured(sid, "echo one")).stdout, "one\n");
		const t0 = performance.now();
		assert.equal((await client.execCaptured(sid, "echo two")).stdout, "two\n");
		assert.ok(performance.now() - t0 < 1500);
		assert.equal(api.h2Connections, 1);
	});
	test("falls back when the guest is too old for it", async (t) => {
		t.after(stop);
		api.handlers.Run = (_start, _stream, _call, { respond, frame, end }) => (respond(), frame({ exit: { exitCode: -1, reason: "capability_unavailable: run" } }), end(), null);
		assert.equal((await client.execCaptured(sid, "echo hi")).stdout, "hi\n");
	});
	for (const [code, status] of [["internal", 200], ["unavailable", 200], ["", 502], ["", 503]]) {
		test(`never runs a command twice when it may have run (${code || status})`, async (t) => {
			t.after(stop);
			api.handlers.Run = () => {
				throw status === 200 ? err(200, code, "lost it") : { http: status, message: "bad gateway" };
			};
			await assert.rejects(client.execCaptured(sid, "echo hi"), /may have run/);
			assert.equal(api.of("ExecuteCommand").length, 0);
			assert.equal(api.of("Run").length, 1);
		});
	}
	test("a policy refusal is final", async (t) => {
		t.after(stop);
		api.handlers.Run = () => {
			throw err(200, "permission_denied", "sandbox execution rejected by abuse policy");
		};
		await assert.rejects(client.execCaptured(sid, "xmrig"), (e) => /rejected by abuse policy$/.test(e.message));
		assert.equal(api.of("ExecuteCommand").length, 0);
	});
	test("a paused sandbox is named as such", async (t) => {
		t.after(stop);
		api.sessions.get(sid).state = "SESSION_STATE_PAUSED";
		api.handlers.Run = () => {
			throw err(200, "unavailable", "guest-agent connection failed");
		};
		await assert.rejects(client.execCaptured(sid, "true"), /sandbox is PAUSED/);
	});
	test("a command cut off by a pause is not reported as never started", async (t) => {
		t.after(stop);
		api.handlers.Run = (_start, _stream, _call, { respond, frame, end }) => {
			fs.writeFileSync(path.join(api.home, ".mcp-exec-left.out"), "");
			api.sessions.get(sid).state = "SESSION_STATE_PAUSED";
			respond(), frame({ started: {} }), end({ error: { code: "unavailable", message: "guest-agent connection failed" } });
			return null;
		};
		await assert.rejects(client.execCaptured(sid, "deploy"), (e) => /may have run/.test(e.message) && /now PAUSED/.test(e.message) && !/not ready/.test(e.message));
		await settle();
		assert.equal(api.of("Remove").length, 3);
	});
	test("a stream refused after the command started is not a second run", async (t) => {
		t.after(stop);
		api.handlers.Run = async (_start, stream, _call, { respond, frame }) => {
			respond(), frame({ started: {} });
			await sleep(50);
			// Node's server cannot send this, so write the RST_STREAM(REFUSED_STREAM) frame by hand.
			const rst = Buffer.from([0, 0, 4, 3, 0, 0, 0, 0, 0, 0, 0, 0, 7]);
			rst.writeUInt32BE(stream.id, 5);
			[...api.sockets].at(-1).write(rst);
			return null;
		};
		await assert.rejects(client.execCaptured(sid, "echo hi"), /REFUSED_STREAM.*may have run/);
		assert.equal(api.of("ExecuteCommand").length, 0);
	});
	test("an error page of any shape is an error, not a crash", async (t) => {
		t.after(stop);
		for (const message of ["null", "[]", '"text"', '{"message":{"toString":1},"code":{}}', ""]) {
			api.handlers.Run = () => {
				throw { http: 500, message };
			};
			await assert.rejects(client.execCaptured(sid, "echo hi"), /Run failed \(500\)/);
		}
	});
	test("odd frames are an error or ignored, not a crash", async (t) => {
		t.after(stop);
		for (const [f, message] of [[null, /before the command's result/], [{ stdout: { length: 1_000_000_000 } }, /before the command's result/], [{ exit: { exitCode: { toString: 1 } } }, /could not be read/]]) {
			api.handlers.Run = (_start, _stream, _call, { respond, frame, end }) => (respond(), frame(f), end(), null);
			await assert.rejects(client.execCaptured(sid, "true"), message);
		}
	});
	test("the call ends with the result or the error, even when the stream stays open", async (t) => {
		t.after(stop);
		for (const [last, ok] of [[{ exit: { exitCode: 0 } }, true], [{ error: { code: "internal", message: "x" } }, false]]) {
			let closed;
			api.handlers.Run = (_start, stream, _call, { respond, frame }) => {
				closed = new Promise((r) => stream.once("close", () => r("closed")));
				respond(), frame({ started: {} });
				if (ok) return frame(last), null;
				const body = Buffer.from(JSON.stringify(last)), h = Buffer.alloc(5);
				h[0] = 2, h.writeUInt32BE(body.length, 1), stream.write(Buffer.concat([h, body]));
				return null;
			};
			const t0 = performance.now();
			const r = await client.execCaptured(sid, "true").catch((e) => e);
			assert.equal(r instanceof Error, !ok);
			assert.ok(performance.now() - t0 < 1000);
			assert.equal(await Promise.race([closed, sleep(7000, "still open", { ref: false })]), "closed");
		}
	});
	test("a command that ran out of time is not ok, whatever its exit code", async (t) => {
		t.after(stop);
		api.handlers.Run = async (start, _stream, call, { respond, frame }) => {
			respond();
			await api.spawn({ command: "sh", args: start.cmd.slice(1), env: start.env }, call, (key, data) => frame({ [key]: data.toString("base64") }));
			return { exitCode: 0, timedOut: true, reason: "timeout" };
		};
		const r = await client.execCaptured(sid, "echo hi");
		assert.deepEqual([r.ok, r.timedOut, r.stdout, r.captureError], [false, true, "hi\n", undefined]);
	});
	test("cancelling while the connection fails does not crash the process", async (t) => {
		t.after(stop);
		const crashes = [];
		const note = (e) => crashes.push(e);
		process.on("uncaughtException", note);
		t.after(() => process.off("uncaughtException", note));
		api.http2.on("session", (s) => setImmediate(() => s.goaway(2)));
		for (let i = 0; i < 30; i++) {
			const cancel = new AbortController();
			setTimeout(() => cancel.abort(), i % 6);
			await client.execCaptured(sid, "true", {}, cancel.signal).catch(() => {});
		}
		await sleep(100);
		assert.deepEqual(crashes, []);
	});
	test("cancelling does not wait for a connection that never opens", async (t) => {
		t.after(stop);
		api.streams = "silent";
		const t0 = performance.now();
		await assert.rejects(client.execCaptured(sid, "true", {}, AbortSignal.timeout(200)), /cancelled/);
		assert.ok(performance.now() - t0 < 1500);
		assert.deepEqual([api.of("Run").length, api.of("ExecuteCommand").length], [0, 0]);
	});
	test("a connection lost midway is an error, not a second run", async (t) => {
		t.after(stop);
		api.handlers.Run = async (_start, stream, _call, { respond, frame }) => {
			respond();
			frame({ started: {} });
			await sleep(50);
			stream.session.destroy();
			return null;
		};
		await assert.rejects(client.execCaptured(sid, "echo hi"), /connection to the sandbox/);
		assert.equal(api.of("ExecuteCommand").length, 0);
		api.handlers = {};
		assert.equal((await client.execCaptured(sid, "echo back")).stdout, "back\n");
	});
	test("a stream that ends without a result is an error", async (t) => {
		t.after(stop);
		api.handlers.Run = (_start, _stream, _call, { respond, frame, end }) => (respond(), frame({ started: {} }), end(), null);
		await assert.rejects(client.execCaptured(sid, "echo hi"), /before the command's result arrived/);
	});
	test("a rejected certificate is replaced once, without a second run", async (t) => {
		t.after(stop);
		await client.execCaptured(sid, "true");
		api.validCert = "cert-2";
		api.calls.length = 0;
		assert.equal((await client.execCaptured(sid, "echo again")).stdout, "again\n");
		assert.deepEqual(api.methods(), ["Run", "CreateSessionCredential", "Run"]);
		assert.equal(ran(), 1);
	});
	test("a certificate with a trailing newline works", async (t) => {
		t.after(stop);
		api.handlers.CreateSessionCredential = () => ({ credential: { credential: `${api.validCert}\n` }, dataPlaneEndpoint: api.url });
		await client.execCaptured(sid, "true");
		assert.deepEqual([api.of("Run").length, api.of("ExecuteCommand").length], [1, 0]);
	});
	test("cancelling stops the command and clears its files", async (t) => {
		t.after(stop);
		const cancel = new AbortController();
		setTimeout(() => cancel.abort(), 400);
		const t0 = performance.now();
		await assert.rejects(client.execCaptured(sid, "sleep 2; touch survivor", {}, cancel.signal), (e) => /cancelled by the MCP client/.test(e.message) && e.clientAbort === "cancelled");
		assert.ok(performance.now() - t0 < 1500);
		await settle();
		assert.equal(api.of("Run")[0].aborted, true);
		assert.deepEqual(captureFiles(api.home), []);
	});
	test("a call cancelled before it starts sends nothing", async (t) => {
		t.after(stop);
		await client.execCaptured(sid, "true");
		await assert.rejects(client.execCaptured(sid, "true", {}, AbortSignal.abort()), /cancelled/);
		assert.equal(ran(), 1);
	});
	test("a command that outlives our patience is stopped", async (t) => {
		t.after(stop);
		const hasty = new TenkiClient("lx_test", api.url, { execTimeoutMs: 500 });
		await assert.rejects(hasty.execCaptured(sid, "sleep 5"), /did not finish within 500ms/);
	});
	test("a command killed by the API deadline still returns its partial output", async (t) => {
		t.after(stop);
		api.handlers.Run = (start, _stream, call) => {
			setTimeout(() => call.child.kill("SIGKILL"), 700);
			return api.spawn({ command: "sh", args: start.cmd.slice(1), env: start.env }, call).then(() => ({ exitCode: -1, timedOut: true, reason: "timeout" }));
		};
		const r = await client.execCaptured(sid, "sh", { args: ["-c", "echo partial; sleep 3"] });
		assert.deepEqual([r.timedOut, r.exitCode, r.stdout], [true, -1, "partial\n"]);
	});
	test("the guest's reason is given when a command cannot start or is cut off", async (t) => {
		t.after(stop);
		for (const reason of ['exec: "sh": executable file not found in $PATH', "session terminated: idle"]) {
			api.handlers.Run = () => ({ exitCode: -1, reason });
			const r = await client.execCaptured(sid, "true");
			assert.deepEqual([r.ok, r.exitCode, r.captureError], [false, -1, reason]);
		}
	});
	for (const [what, bytes] of [["a flood of output", (stream, { frame }) => { for (let i = 0; i < 60; i++) frame({ stdout: Buffer.alloc(30_000).toString("base64") }); }], ["a message claiming to be huge", (stream) => stream.write(Buffer.from([0, 0xff, 0xff, 0xff, 0xff, 1]))], ["a flood of stderr", (_stream, { frame }) => { for (let i = 0; i < 200; i++) frame({ stderr: Buffer.alloc(30_000).toString("base64") }); }], ["a compression bomb", (stream) => { const z = gzipSync(Buffer.alloc(50_000_000, 32)); const h = Buffer.alloc(5); h[0] = 1; h.writeUInt32BE(z.length, 1); stream.write(Buffer.concat([h, z])); }]]) {
		test(`${what} is not taken into memory`, async (t) => {
			t.after(stop);
			api.handlers.Run = (_start, stream, _call, tools) => (tools.respond(), tools.frame({ started: {} }), bytes(stream, tools), null);
			await assert.rejects(client.execCaptured(sid, "true"), /could not be read/);
		});
	}
	test("a non-numeric exit code is a failure", async (t) => {
		t.after(stop);
		api.handlers.Run = () => ({ exitCode: "wat" });
		assert.equal((await client.execCaptured(sid, "true")).exitCode, -1);
	});
	test("many commands share one connection", async (t) => {
		t.after(stop);
		const out = await Promise.all(Array.from({ length: 20 }, (_, i) => client.execCaptured(sid, `sleep 0.2; echo ${i}`)));
		assert.deepEqual(out.map((r) => r.stdout.trim()), Array.from({ length: 20 }, (_, i) => String(i)));
		assert.equal(api.h2Connections, 1);
	});
	test("an unused connection does not keep the process alive", async (t) => {
		t.after(stop);
		const script = `import { TenkiClient } from ${JSON.stringify(new URL("../dist/client.js", import.meta.url).href)};
			console.log((await new TenkiClient("lx_test", ${JSON.stringify(api.url)}).execCaptured(${JSON.stringify(sid)}, "echo hi")).stdout);`;
		const t0 = performance.now();
		const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
		await new Promise((r) => child.on("exit", r));
		assert.equal(api.of("Run").length, 1);
		assert.ok(performance.now() - t0 < 8000);
	});
});

describe("file calls over the shared connection", () => {
	let api, client, sid;
	beforeEach(async () => {
		api = await FakeApi.start();
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	const stop = () => api.stop();
	const versions = (m) => api.of(m).map((c) => c.http);

	test("commands and files use one connection, opened when the sandbox is created", async (t) => {
		t.after(stop);
		const { session } = await client.createSession({});
		await sleep(100);
		assert.equal(api.h2Connections, 1);
		await client.writeTextFile(session.id, "a.txt", "hi");
		await client.execCaptured(session.id, "true");
		assert.equal(await client.readTextFile(session.id, "a.txt"), "hi");
		assert.deepEqual([api.h2Connections, ...versions("WriteFile"), ...versions("Run"), ...versions("ReadFile")], [1, 2, 2, 2]);
	});
	test("without HTTP/2 they use HTTP/1.1", async (t) => {
		t.after(stop);
		api.streams = "h1";
		await client.writeTextFile(sid, "a.txt", "hi");
		assert.equal(await client.readTextFile(sid, "a.txt"), "hi");
		assert.deepEqual([...versions("WriteFile"), ...versions("ReadFile")], [1, 1]);
	});
	test("a large file survives the trip both ways", async (t) => {
		t.after(stop);
		const big = "é\n".repeat(3_000_000);
		await client.writeTextFile(sid, "big.txt", big);
		assert.equal((await client.readTextFile(sid, "big.txt")) === big, true);
	});
	test("a lost connection is retried for a read and reported for a write", async (t) => {
		t.after(stop);
		fs.writeFileSync(path.join(api.home, "a.txt"), "hi");
		let drops = 1;
		const drop = (_b, req) => {
			if (drops-- > 0) req.stream.session.destroy();
			return { content: Buffer.from("hi").toString("base64") };
		};
		api.handlers = { ReadFile: drop, WriteFile: drop };
		assert.equal(await client.readTextFile(sid, "a.txt"), "hi");
		assert.equal(api.of("ReadFile").length, 2);
		drops = 1;
		await assert.rejects(client.writeTextFile(sid, "a.txt", "new"));
		assert.equal(api.of("WriteFile").length, 1);
	});
	test("a server that says goodbye is reconnected to", async (t) => {
		t.after(stop);
		let session;
		api.http2.on("session", (s) => (session = s));
		await client.execCaptured(sid, "true");
		session.goaway(0);
		await sleep(50);
		assert.equal((await client.execCaptured(sid, "echo again")).stdout, "again\n");
		assert.deepEqual([api.h2Connections, api.of("Run").length, api.of("ExecuteCommand").length], [2, 2, 0]);
	});
	test("cancelling and timing out stop the request", async (t) => {
		t.after(stop);
		api.handlers.List = () => sleep(3000, {}, { ref: false });
		const cancel = new AbortController();
		setTimeout(() => cancel.abort(), 200);
		await assert.rejects(client.data(sid, "List", {}, cancel.signal), /List was cancelled/);
		await sleep(50);
		assert.equal(api.of("List")[0].aborted, true);
		const hasty = new TenkiClient("lx_test", api.url, { timeoutMs: 400 });
		await assert.rejects(hasty.data(sid, "Remove", {}).then(() => hasty.data(sid, "List", {})), /timed out/);
	});
	test("a timeout names the whole budget, not what was left of it", async (t) => {
		t.after(stop);
		api.handlers.CreateSessionCredential = () => sleep(150, { credential: { credential: api.validCert }, dataPlaneEndpoint: api.url });
		api.handlers.List = () => sleep(3000, {}, { ref: false });
		await assert.rejects(new TenkiClient("lx_test", api.url, { timeoutMs: 500 }).data(sid, "Mkdir", { path: "x" }).then(() => new TenkiClient("lx_test", api.url, { timeoutMs: 500 }).data(sid, "List", {})), /timed out after 500ms/);
	});
	test("a response larger than it should be is refused", async (t) => {
		t.after(stop);
		api.handlers.ReadFile = () => ({ content: "A".repeat(5_000_000) });
		await assert.rejects(client.readFileBytes(sid, "a.txt", { maxBytes: 1000 }), /more than the expected/);
		assert.equal(api.of("ReadFile").length, 1);
	});
});

describe("client safety", () => {
	let api, client, sid;
	before(async () => {
		api = await FakeApi.start();
		sid = api.addSession();
		client = new TenkiClient("lx_test", api.url);
	});
	after(() => api.stop());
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
		await assert.rejects(client.runCode("shell", `true # ${"x".repeat(200_000)}`), /WriteFile failed/);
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
	test("costs one request between creating and terminating the sandbox", async (t) => {
		t.after(stop);
		await client.runCode("shell", "true");
		await settle();
		assert.deepEqual(api.methods(), ["WhoAmI", "CreateSession", "Run", "TerminateSession"]);
	});
	test("runs code as it was given, whatever its size or content", async (t) => {
		t.after(stop);
		const awkward = "printf '%s' \"é\t\\$(echo x)\" # 'quote\n";
		assert.equal((await client.runCode("shell", awkward)).stdout, "é\t$(echo x)");
		const long = `echo ${"y".repeat(150_000)} | wc -c`;
		assert.equal((await client.runCode("shell", long)).stdout.trim(), "150001");
	});
});
