/**
 * A local stand-in for the Luxor API. Records every request, keeps sandboxes in
 * memory, and runs ExecuteCommand for real in a temporary home directory, so
 * exec is tested by what a shell does and not by matching script text.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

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

	static async start() {
		const api = new FakeApi();
		api.home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fake-sandbox-")));
		api.server = http.createServer((req, res) => void api.serve(req, res));
		api.server.on("connection", (s) => api.connections.add(s.remotePort));
		await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
		api.url = `http://127.0.0.1:${api.server.address().port}`;
		return api;
	}
	async stop() {
		this.server.closeAllConnections();
		await new Promise((r) => this.server.close(r));
		fs.rmSync(this.home, { recursive: true, force: true });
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
		const call = { method, plane: data ? "data" : "control", body: data ? body.request : body, headers: req.headers, aborted: false };
		this.calls.push(call);
		res.on("close", () => (call.aborted = !res.writableFinished));
		if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
		try {
			const custom = this.handlers[method];
			const out = custom ? await custom(call.body, req, call) : data ? this.data(method, call.body, req) : await this.control(method, call.body, call);
			res.writeHead(200, { "Content-Type": "application/json", Connection: "keep-alive" }).end(JSON.stringify(data ? { response: out } : out));
		} catch (e) {
			res.writeHead(e.status ?? 500, { "Content-Type": "application/json", ...(e.headers ?? {}) }).end(JSON.stringify({ code: e.code ?? "internal", message: e.message, ...(e.details ? { details: e.details } : {}) }));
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

	/** Like the guest agent: runs in the home directory; on timeout only the direct child is killed. */
	execute({ command, args = [], env = {}, timeout }, call) {
		const guestEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, this.inGuest(v)]));
		return new Promise((resolve) => {
			const child = spawn(command === "sh" ? this.shell : command, args.map((a) => this.inGuest(a)), { cwd: this.home, env: { PATH: this.path ?? process.env.PATH, HOME: this.home, ...guestEnv }, stdio: "ignore" });
			call.child = child;
			let timedOut = false;
			const timer = timeout && setTimeout(() => ((timedOut = true), child.kill("SIGKILL")), Number.parseFloat(timeout) * 1000);
			child.on("error", () => resolve({ exitCode: 127 }));
			child.on("exit", (code) => {
				clearTimeout(timer);
				resolve(timedOut ? { exitCode: -1, status: "COMMAND_STATUS_TIMED_OUT" } : { exitCode: code || undefined, status: "COMMAND_STATUS_EXITED" });
			});
		});
	}

	/** /home/tenki stands for the temporary home, so nothing depends on, or touches, a real one on this machine. */
	locate(p) {
		return path.resolve(this.home, p.replace(/^\/home\/tenki(?=\/|$)/, "."));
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
