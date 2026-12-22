/**
 * The data plane's `Run` method: one command, with its output and exit code on
 * the same HTTP/2 stream. Bidirectional, so fetch cannot call it. Messages are
 * Connect JSON envelopes: a flag byte, a 32-bit length, then the message.
 */
import http2 from "node:http2";
import { gunzipSync } from "node:zlib";

import { ApiError, clientAbort } from "./errors.js";
import { ByteBuffer, NotStarted, openStream, wasRefused } from "./http2.js";

const RUN_PATH = "/tenki.sandbox.v1.SandboxSessionDataPlaneService/Run";
const MAX_ERROR_BYTES = 8_192;
/** Keepalives, and JSON around output that arrives in small pieces. */
const MAX_OVERHEAD_BYTES = 4 * 1024 * 1024;
/** The platform ends the stream itself after a result. Ending it first could stop what the command left running. */
const LINGER_MS = 5_000;

const FLAG_GZIP = 1;
const FLAG_END = 2;

/** Refusals that come before the command. A policy's permission_denied is one too, but must not be worked around. */
const REFUSED_CODES = new Set(["unauthenticated", "not_found", "unimplemented", "failed_precondition", "invalid_argument"]);
const REFUSED_STATUSES = new Set([400, 401, 404, 405, 415, 421, 429, 505]);
/** Answers of the edge itself. Any other 503 may come from behind it. */
const EDGE_NOT_READY = /^(proxy capacity exhausted|route state is initializing|secure node-agent transport unavailable)/;
/** What the sandbox's host reports as an exit when the guest is too old for `Run`. */
const GUEST_WITHOUT_RUN = /^capability_unavailable\b/;

/** The platform refused or gave up on the command. */
export class RunError extends ApiError {
	constructor(
		message: string,
		status: number,
		code: string,
		/** The command was seen running, so it did something. */
		readonly started: boolean,
	) {
		super(message, status, code);
	}
}

const noResult = () => new Error("The connection to the sandbox closed before the command's result arrived. The command may have run, completely or in part.");
const asString = (value: unknown): string => (typeof value === "string" ? value : "");

function parseError(text: string): { code: string; message: string } {
	try {
		const body = JSON.parse(text) as Record<string, unknown> | null;
		return { code: asString(body?.code), message: asString(body?.message) };
	} catch {
		return { code: "", message: "" }; // a gateway's own page
	}
}

const envelope = (message: unknown): Buffer => {
	const body = Buffer.from(JSON.stringify(message));
	const head = Buffer.alloc(5);
	head.writeUInt32BE(body.length, 1);
	return Buffer.concat([head, body]);
};

/** Splits a byte stream into envelopes, refusing any that would not fit the expected result. */
class EnvelopeReader {
	private readonly pending = new ByteBuffer();
	private total = 0;
	constructor(private readonly maxBytes: number) {}

	*push(chunk: Buffer): Generator<{ end: boolean; message: Record<string, any> }> {
		this.pending.append(chunk);
		let at = 0;
		try {
			while (this.pending.length - at >= 5) {
				const bytes = this.pending.view().subarray(at);
				const flags = bytes[0]!;
				const length = bytes.readUInt32BE(1);
				if (length > this.maxBytes) throw new Error(`a ${length}-byte message is more than expected`);
				if (bytes.length < 5 + length) return;
				at += 5 + length;
				const body = bytes.subarray(5, 5 + length);
				const text = flags & FLAG_GZIP ? gunzipSync(body, { maxOutputLength: this.maxBytes }) : body;
				this.total += text.length;
				if (this.total > this.maxBytes + MAX_OVERHEAD_BYTES) throw new Error("the sandbox sent more than expected");
				yield { end: Boolean(flags & FLAG_END), message: (JSON.parse(text.toString("utf8") || "{}") as Record<string, any> | null) ?? {} };
			}
		} finally {
			this.pending.drop(at);
		}
	}
}

export interface RunRequest {
	endpoint: string;
	certificate: string;
	sessionId: string;
	cmd: string[];
	env: Record<string, string>;
	/** The sandbox stops the command after this long. */
	timeoutMs?: number;
	/** We stop waiting after this long, which also stops the command. */
	budgetMs: number;
	/** More stdout than this is an error. */
	maxOutputBytes: number;
	signal?: AbortSignal;
}

export interface RunResult {
	exitCode: number;
	timedOut: boolean;
	/** Why it ended, in the guest's words: "exit", "signaled", or an error when it could not start. */
	reason: string;
	stdout: Buffer;
}

/** Throws {@link NotStarted} only when the command certainly did not run. */
export async function runStream(request: RunRequest): Promise<RunResult> {
	const { budgetMs, signal } = request;
	const cancelled = () => clientAbort("cancelled", "The command was cancelled by the MCP client, and stopped.");
	const headers = {
		"content-type": "application/connect+json",
		"connect-protocol-version": "1",
		"connect-accept-encoding": "gzip",
		"x-tenki-session-cert": request.certificate,
	};
	const stream = await openStream(`${request.endpoint.replace(/\/+$/, "")}${RUN_PATH}`, headers, cancelled, signal);

	return new Promise<RunResult>((resolve, reject) => {
		let status = 0;
		let retryAfter = false;
		let started = false;
		let done = false;
		let failure: Error | undefined;
		const stdout: Buffer[] = [];
		let stdoutBytes = 0;
		const errorBody = new ByteBuffer();
		const reader = new EnvelopeReader(2 * request.maxOutputBytes + MAX_ERROR_BYTES); // base64 and JSON around it

		const stop = (e: Error) => {
			failure ??= e;
			stream.close(http2.constants.NGHTTP2_CANCEL);
		};
		const release = () => {
			clearTimeout(deadline);
			signal?.removeEventListener("abort", onAbort);
		};
		const refused = (code: string, message: string, httpStatus: number) => {
			const text = `Run failed (${code || httpStatus}): ${message}`;
			const edgeRefusal = httpStatus === 503 && (retryAfter || EDGE_NOT_READY.test(message));
			if (!started && (REFUSED_CODES.has(code) || (!code && (REFUSED_STATUSES.has(httpStatus) || edgeRefusal)))) return new NotStarted(text, code || (httpStatus === 401 ? "unauthenticated" : ""));
			if (code === "permission_denied" && !started) return new RunError(text, httpStatus, code, false);
			return new RunError(`${text}. The command may have run, completely or in part.`, httpStatus, code, started);
		};
		const onAbort = () => stop(cancelled());
		signal?.addEventListener("abort", onAbort, { once: true });
		const deadline = setTimeout(() => stop(clientAbort("timeout", `The command did not finish within ${budgetMs}ms and was stopped.`)), budgetMs);

		const onFrame = (frame: Record<string, any>) => {
			if (frame.started) started = true;
			if (typeof frame.stdout === "string") {
				const bytes = Buffer.from(frame.stdout, "base64");
				stdoutBytes += bytes.length;
				if (stdoutBytes > request.maxOutputBytes) throw new Error(`more than the expected ${request.maxOutputBytes} bytes of output`);
				stdout.push(bytes);
			}
			if (frame.exit) {
				const reason = asString(frame.exit.reason);
				if (!started && GUEST_WITHOUT_RUN.test(reason)) return stop(new NotStarted(reason));
				done = true;
				release();
				setTimeout(() => stream.close(http2.constants.NGHTTP2_CANCEL), LINGER_MS).unref();
				// proto3 omits zero values, so an absent code is 0; an unparseable one must not pass for success.
				const code = Number(frame.exit.exitCode ?? 0);
				resolve({ exitCode: Number.isFinite(code) ? Math.trunc(code) : -1, timedOut: frame.exit.timedOut === true, reason, stdout: Buffer.concat(stdout) });
			}
		};
		stream.on("response", (received) => {
			status = Number(received[":status"]);
			retryAfter = received["retry-after"] !== undefined;
		});
		stream.on("data", (chunk: Buffer) => {
			if (failure || done) return;
			if (status !== 200) {
				if (errorBody.length < MAX_ERROR_BYTES) errorBody.append(chunk);
				return;
			}
			try {
				for (const { end, message } of reader.push(chunk)) {
					if (!end) onFrame(message.frame ?? {});
					else stop(message.error ? refused(asString(message.error.code), asString(message.error.message) || "unknown error", status) : noResult());
					if (failure || done) return;
				}
			} catch (e) {
				stop(new Error(`The command's output could not be read: ${(e as Error).message}. The command was stopped.`));
			}
		});
		stream.on("error", (e) => {
			failure ??=
				wasRefused(stream) && !status
					? new NotStarted(e.message)
					: new Error(`The connection to the sandbox was lost (${e.message}). The sandbox stops a command that loses its caller, so it may have run in part.`);
		});
		stream.once("close", () => {
			release();
			if (!failure && status !== 0 && status !== 200) {
				const text = errorBody.view().toString("utf8");
				const { code, message } = parseError(text);
				failure = refused(code, message || text.trim().slice(0, 300) || "no details", status);
			}
			// After an exit this does nothing.
			reject(failure ?? noResult());
		});
		// Leaving our side open would tell the sandbox that stdin may follow. The wrapper gives the command an empty one.
		stream.end(
			envelope({ frame: { start: { sessionId: request.sessionId, cmd: request.cmd, env: request.env, ...(request.timeoutMs ? { timeoutMs: request.timeoutMs } : {}) } } }),
		);
	});
}
