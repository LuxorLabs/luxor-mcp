/**
 * A local stand-in for the Luxor API. Records every request, keeps sandboxes in
 * memory, and runs commands for real in a temporary home directory, so exec is
 * tested by what a shell does and not by matching script text. One port serves
 * HTTP/1.1 and HTTP/2, like the real thing.
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

const CONTROL = "/tenki.sandbox.v1.SandboxService/";
const DATA = "/tenki.sandbox.v1.SandboxSessionDataPlaneService/";

export class FakeApi {
	/** Per-method overrides: (body, req) => response object, or throw {status, code, message, details}. */
	handlers = {};
	calls = [];
	sessions = new Map();
	shell = "sh";
	/** False for an image without /home/tenki. */
	homeExists = true;
	validCert = "cert-1";
	latencyMs = 0;
	connections = new Set();
	/** "h2" serves Run; "h1" closes HTTP/2 connections, "silent" never answers them. */
	streams = "h2";
	h2Connections = 0;
	sockets = new Set();
	shellDirs = [];

	static async start() {
		const api = new FakeApi();
		api.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fake-sandbox-")));
		api.http1 = http.createServer((req, res) => void api.serve(req, res));
		api.http2 = http2.createServer();
		api.http2.on("stream", (stream, headers) => headers[":path"] === `${DATA}Run` && void api.serveStream(stream, headers));
		api.http2.on("request", (req, res) => req.url === `${DATA}Run` || void api.serve(req, res));
		api.http2.on("sessionError", () => {});
		api.server = net.createServer((socket) => {
			api.sockets.add(socket);
			socket.on("close", () => api.sockets.delete(socket)).on("error", () => {});
			socket.once("readable", () => {
				const first = socket.read();
				if (!first) return;
				socket.unshift(first);
				if (first.subarray(0, 3).toString() !== "PRI") return api.connections.add(socket.remotePort), api.http1.emit("connection", socket);
				api.h2Connections++;
				if (api.streams === "h1") return socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
				if (api.streams === "h2") api.http2.emit("connection", socket);
			});
		});
		await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
		api.url = `http://127.0.0.1:${api.server.address().port}`;
		return api;
	}
	async stop() {
		for (const s of this.sockets) s.destroy();
		await new Promise((r) => this.server.close(r));
		for (const dir of [this.home, ...this.shellDirs]) fs.rmSync(dir, { recursive: true, force: true });
	}
	methods() {
		return this.calls.map((c) => c.method);
	}
	of(method) {
		return this.calls.filter((c) => c.method === method);
	}
	last(method) {
		return this.of(method).at(-1)?.body;
	}
	addSession(extra = {}) {
		const id = `00000000-0000-4000-8000-${String(this.sessions.size + 1).padStart(12, "0")}`;
		this.sessions.set(id, { id, state: "SESSION_STATE_RUNNING", createdAt: "2026-01-01T00:00:00.123456Z", ownerId: "owner-secretless", hostId: "host-internal", ...extra });
		return id;
	}

	async serve(req, res) {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body = raw ? JSON.parse(raw) : {};
		const data = req.url.startsWith(DATA);
		const method = req.url.slice(req.url.lastIndexOf("/") + 1);
		const call = { method, plane: data ? "data" : "control", body: data ? body.request : body, headers: req.headers, http: req.httpVersionMajor, aborted: false };
		this.calls.push(call);
		res.on("error", () => {});
		(req.stream ?? res).once("close", () => (call.aborted = !(req.stream ? res.writableEnded : res.writableFinished)));
		if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
		try {
			const custom = this.handlers[method];
			const out = custom ? await custom(call.body, req, call) : data ? this.data(method, call.body, req) : await this.control(method, call.body, call);
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data ? { response: out } : out));
		} catch (e) {
			res.writeHead(e.status ?? 500, { "Content-Type": "application/json", ...(e.headers ?? {}) }).end(JSON.stringify({ code: e.code ?? "internal", message: e.message, ...(e.details ? { details: e.details } : {}) }));
		}
	}

	/** `Run`: envelopes both ways. Handlers may return `{ exit }`-style frames, throw a refusal, or answer with `raw(stream)`. */
	async serveStream(stream, headers) {
		const call = { method: "Run", plane: "data", headers, http: 2, aborted: false };
		stream.on("error", () => {});
		const done = new Promise((r) => stream.once("close", r));
		const buf = [];
		for await (const chunk of stream) buf.push(chunk);
		const start = JSON.parse(Buffer.concat(buf).subarray(5).toString()).frame.start;
		call.body = start;
		this.calls.push(call);
		let ended = false;
		done.then(() => (call.aborted = !ended, call.aborted && call.child?.kill("SIGTERM")));
		const send = (message, flags = 0) => {
			if (stream.destroyed) return;
			const gzip = headers["connect-accept-encoding"] === "gzip" && !flags;
			const body = gzip ? gzipSync(JSON.stringify(message)) : Buffer.from(JSON.stringify(message));
			const head = Buffer.alloc(5);
			head[0] = flags | (gzip ? 1 : 0);
			head.writeUInt32BE(body.length, 1);
			stream.write(Buffer.concat([head, body]));
		};
		const frame = (f) => send({ frame: f });
		const respond = () => stream.headersSent || stream.destroyed || stream.respond({ ":status": 200, "content-type": "application/connect+json", "connect-content-encoding": "gzip" });
		const end = (trailer = {}) => ((ended = true), send(trailer, 2), stream.end());
		if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
		try {
			if (headers["x-tenki-session-cert"] !== this.validCert) throw err(401, "unauthenticated", "bad session certificate");
			this.session(start.sessionId);
			const custom = await this.handlers.Run?.(start, stream, call, { respond, frame, end });
			if (custom === null) return; // the handler answered
			respond();
			frame({ started: { pid: "1" } });
			const exit = custom ?? (await this.spawn({ command: start.cmd[0], args: start.cmd.slice(1), env: start.env, timeoutMs: start.timeoutMs }, call, (key, data) => frame({ [key]: data.toString("base64") })));
			frame({ exit });
			end();
		} catch (e) {
			if (e.http) return stream.respond({ ":status": e.http, ...e.headers }), stream.end(e.message);
			respond();
			end({ error: { code: e.code ?? "internal", message: e.message } });
		}
	}

	session(id) {
		const s = this.sessions.get(id);
		if (!s) throw err(404, "not_found", "session not found");
		return s;
	}

	async control(method, body, call) {
		switch (method) {
			case "WhoAmI":
				return { ownerType: "USER", ownerId: "owner-1", workspaces: [{ workspaceId: "ws-1", name: "Test" }] };
			case "CreateSession": {
				const id = this.addSession({ name: body.name });
				return { session: this.sessions.get(id), credential: { credential: this.validCert }, dataPlaneEndpoint: this.url };
			}
			case "GetSession":
				return { session: this.session(body.sessionId) };
			case "TerminateSession":
				this.session(body.sessionId).state = "SESSION_STATE_TERMINATED";
				return { session: this.session(body.sessionId) };
			case "ListSessions":
			case "ListWorkspaceSandboxes":
				return { sessions: [...this.sessions.values()] };
			case "CreateSessionCredential":
				this.session(body.sessionId);
				return { credential: { credential: this.validCert }, dataPlaneEndpoint: this.url };
			case "ExecuteCommand":
				return { execution: await this.execute(body, call) };
			default:
				return {};
		}
	}

	/** ExecuteCommand's view of a command: no output. On timeout only the direct child is killed. */
	async execute({ command, args, env, timeout }, call) {
		const r = await this.spawn({ command, args, env, timeoutMs: timeout && Number.parseFloat(timeout) * 1000 }, call);
		return r.timedOut ? { exitCode: -1, status: "COMMAND_STATUS_TIMED_OUT" } : { exitCode: r.exitCode, status: "COMMAND_STATUS_EXITED" };
	}

	/** Like the guest agent: runs in the home directory, and with `onData` waits until nobody holds the output any more. */
	spawn({ command, args = [], env = {}, timeoutMs }, call, onData) {
		const guestEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, this.inGuest(v)]));
		const PATH = this.path ?? `${this.shellDir()}:${process.env.PATH}`;
		return new Promise((resolve) => {
			// Run leaves stdin open for as long as the command lives.
			const child = spawn(command === "sh" && this.path ? path.join(this.path, "sh") : command, args.map((a) => this.inGuest(a)), { cwd: this.home, env: { PATH, HOME: this.home, ...guestEnv }, stdio: onData ? "pipe" : "ignore" });
			call.child = child;
			let timedOut = false;
			const timer = timeoutMs && setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), timeoutMs);
			child.stdout?.on("data", (d) => onData("stdout", d));
			child.stderr?.on("data", (d) => onData("stderr", d));
			child.on("error", (e) => (clearTimeout(timer), resolve({ exitCode: -1, reason: e.message })));
			child.on(onData ? "close" : "exit", (code, signal) => {
				clearTimeout(timer);
				resolve(timedOut ? { exitCode: -1, timedOut: true, reason: "timeout" } : { exitCode: code ?? -1, reason: signal ? "signaled" : "exit" });
			});
		});
	}

	/** A directory in which `sh` is the shell under test. */
	shellDir() {
		const dir = path.join(this.home, "..", `${path.basename(this.home)}-${path.basename(this.shell)}`);
		if (!fs.existsSync(dir)) {
			fs.mkdirSync(dir);
			fs.symlinkSync(this.shell.includes("/") ? this.shell : execFileSync("which", [this.shell], { encoding: "utf8" }).trim(), path.join(dir, "sh"));
			this.shellDirs.push(dir);
		}
		return dir;
	}

	/** /home/tenki stands for the temporary home, so nothing depends on, or touches, a real one on this machine. */
	locate(p) {
		return path.resolve(this.home, p.replace(/^\/home\/tenki(?=\/|$)/, this.homeExists ? "." : "absent"));
	}
	inGuest(s) {
		return s.replaceAll("/home/tenki", this.homeExists ? this.home : `${this.home}/absent`);
	}

	data(method, { path: p }, req) {
		if (req.headers["x-tenki-session-cert"] !== this.validCert) throw err(401, "unauthenticated", "bad session certificate");
		const file = this.locate(p ?? ".");
		if (!file.startsWith(this.home)) throw err(403, "permission_denied", `path outside workdir: ${p}`);
		if (method === "WriteFile") return fs.writeFileSync(file, Buffer.from(this.calls.at(-1).body.content ?? "", "base64")), {};
		if (method === "Mkdir") return fs.mkdirSync(file, { recursive: true }), {};
		if (!fs.existsSync(file)) {
			if (method === "Stat") return { exists: false };
			throw err(404, "not_found", `open ${p}: no such file or directory`);
		}
		const stat = fs.statSync(file);
		if (method === "ReadFile") return { content: fs.readFileSync(file).toString("base64") };
		if (method === "Stat") return { exists: true, isDir: stat.isDirectory(), size: String(stat.size) };
		if (method === "Remove") return fs.rmSync(file, { recursive: true }), {};
		if (method === "List") return { entries: fs.readdirSync(file).map((name) => ({ name, path: path.join(file, name), size: String(fs.statSync(path.join(file, name)).size) })) };
		return {};
	}
}

export const err = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
export const text = (r) => r.content?.[0]?.text ?? "";
export const json = (r) => JSON.parse(text(r));
