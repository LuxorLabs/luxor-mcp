/** One path for every tool call: validate, run, explain failures, audit. */
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";

import type { TenkiClient } from "./client.js";
import { ApiError } from "./errors.js";
import { type ExposedTool, type Exposure, renameTools } from "./exposure.js";
import { toolName } from "./toolNames.js";
import type { ToolResult } from "./result.js";

const PROGRESS_INTERVAL_MS = 10_000;
/** The closest-name search costs time per unknown argument, so it is bounded and not only its output. */
const MAX_REPORTED_ISSUES = 8;

export interface DispatchOptions {
	client: TenkiClient | null;
	exposure: Exposure;
	audit: boolean;
	/** Opaque caller id for the audit log, so one caller's retries can be told from another's. */
	caller?: string;
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const failure = (text: string): ToolResult => ({ isError: true, content: [{ type: "text", text: renameTools(text) }] });

export async function callTool(name: string, rawArgs: unknown, extra: Extra, opts: DispatchOptions): Promise<ToolResult> {
	const tool = opts.exposure.resolve(name);
	if (typeof tool === "string") return failure(tool);

	const args = rawArgs ?? {};
	const parsed = tool.input.safeParse(args);
	const log = opts.audit ? auditCall(tool, args, opts.caller) : undefined;
	if (!parsed.success) {
		log?.(false, 0, "invalid_argument");
		return failure(`${tool.def.name}: ${explainIssues(parsed.error, tool)}`);
	}

	const stopProgress = reportProgress(extra);
	try {
		// Only the credential check runs without a client; exposure refuses the rest.
		const result = await tool.def.run(parsed.data, { client: opts.client as TenkiClient, signal: extra.signal });
		log?.(result.isError !== true, resultBytes(result));
		return result;
	} catch (e) {
		const code = e instanceof ApiError ? e.code || `http_${e.status}` : (e as { clientAbort?: string })?.clientAbort ?? "error";
		log?.(false, 0, code);
		const message = e instanceof Error ? e.message : String(e);
		const next = nextStep(e, message, tool.def.name, opts.exposure);
		return failure(next ? `${message}\n${next}` : message);
	} finally {
		stopProgress();
	}
}

const resultBytes = (r: ToolResult): number => r.content.reduce((n, c) => n + Buffer.byteLength(c.text), 0);

/** Log the tool and its argument names, never values. Unknown names are only counted: they are caller-controlled text. */
function auditCall(tool: ExposedTool, args: unknown, caller?: string): (ok: boolean, bytes: number, code?: string) => void {
	const name = toolName(tool.def.name);
	const keys = args && typeof args === "object" ? Object.keys(args) : [];
	const known = keys.filter((k) => Object.hasOwn(tool.def.input, k));
	console.error(`[tenki-mcp audit] ${name}${known.length ? ` args=[${known.join(",")}]` : ""}`);
	const started = performance.now();
	return (ok, bytes, code) => {
		const unknown = keys.length - known.length;
		console.error(
			`[tenki-mcp result] ${name} ok=${ok}${code ? ` code=${code}` : ""} ms=${Math.round(performance.now() - started)} bytes=${bytes}${unknown ? ` unknown_args=${unknown}` : ""}${caller ? ` caller=${caller}` : ""}`,
		);
	};
}

/** Tell a client that asked for progress that a slow call is still alive, so it does not give up on it. */
function reportProgress(extra: Extra): () => void {
	const progressToken = extra._meta?.progressToken;
	if (progressToken === undefined) return () => {};
	let progress = 0;
	const timer = setInterval(() => {
		progress += PROGRESS_INTERVAL_MS / 1000;
		void extra
			.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message: `Still running after ${progress}s` } })
			.catch(() => clearInterval(timer));
	}, PROGRESS_INTERVAL_MS);
	timer.unref();
	return () => clearInterval(timer);
}

/** Validation errors in one line each, naming the argument the caller probably meant. */
function explainIssues(error: z.ZodError, tool: ExposedTool): string {
	const accepted = Object.keys(tool.input.shape);
	const lines = error.issues.flatMap((issue) => {
		if (issue.code === "unrecognized_keys" && issue.path.length === 0) {
			return issue.keys.slice(0, MAX_REPORTED_ISSUES).map((key) => {
				const reason = tool.unavailable.get(key);
				if (reason) return `argument "${key}" is not available: ${reason}.`;
				const near = closest(key, accepted);
				return `unknown argument ${JSON.stringify(key.slice(0, 80))}${near ? `; did you mean "${near}"?` : `. Accepted: ${accepted.join(", ") || "none"}.`}`;
			});
		}
		const path = issue.path.join(".");
		return [`${path ? `${path}: ` : ""}${issue.message}`];
	});
	return `${lines.slice(0, MAX_REPORTED_ISSUES).join("\n")}\nNothing was sent.`;
}

/** The accepted name that shares a word stem with, or is within two edits of, what was typed. */
export function closest(typed: string, names: readonly string[]): string | undefined {
	const t = typed.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
	const words = new Set(t.split(/[_-]/).filter((w) => w.length > 2));
	let best: string | undefined;
	let bestScore = 0;
	for (const name of names) {
		if (t.length > 64) break;
		const d = distance(t, name);
		const shared = name.split("_").filter((w) => words.has(w)).length;
		const score = d === 0 ? 100 : d <= 2 && name.length > 3 ? 50 - d : name.startsWith(t) || t.startsWith(name) ? 40 : shared ? shared * 10 - Math.abs(name.split("_").length - words.size) : 0;
		if (score > bestScore) [best, bestScore] = [name, score];
	}
	return best;
}

function distance(a: string, b: string): number {
	let row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const next = [i];
		for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
		row = next;
	}
	return row[b.length]!;
}

/** What to do about a failure, naming only tools this caller can see. */
function nextStep(e: unknown, message: string, tool: string, exposure: Exposure): string | undefined {
	if (!(e instanceof ApiError)) return undefined;
	const has = (name: string) => name !== tool && exposure.isListed(name);
	if (e.status === 401 || e.code === "unauthenticated") return "The credential was rejected: it may be expired or revoked. Reconnect the server, or set a valid LUXOR_API_KEY and restart it.";
	if (/outside workdir/.test(message)) return has("tenki_exec") ? "File tools only reach the sandbox home directory. Use tenki_exec for other paths." : "File tools only reach the sandbox home directory.";
	if (/too large/i.test(message) && has("tenki_exec")) return "Read part of it with tenki_exec, e.g. head, tail or sed -n '1,200p'.";
	if (e.code === "resource_exhausted" && /quota|concurren|storage|workspace limit/i.test(message) && has("tenki_get_workspace_usage")) return "tenki_get_workspace_usage shows current use against the limits.";
	if (/session is not ready/.test(message) && has("tenki_resume_sandbox")) return "The sandbox is not running. If tenki_get_sandbox shows PAUSED, call tenki_resume_sandbox.";
	const missing = e.code === "not_found" ? message.slice(message.indexOf(":") + 1) : ""; // without the method name
	if (/snapshot/i.test(missing) && has("tenki_list_snapshots")) return "tenki_list_snapshots shows the snapshots that exist.";
	if (/session/i.test(missing) && has("tenki_list_sandboxes")) return "The sandbox may have been terminated. tenki_list_sandboxes shows the ones that exist.";
	return undefined;
}
