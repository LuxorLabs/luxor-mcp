/**
 * HTTP/2 connections to sandboxes, shared by commands and file calls: one per
 * sandbox endpoint, opened as soon as a sandbox exists and closed when unused.
 */
import http2 from "node:http2";
import { gunzipSync } from "node:zlib";

import { clientAbort } from "./errors.js";
import { fetchUsesProxy } from "./keepAlive.js";

/** Node's 64 KiB would cost a round trip per 64 KiB received. This holds the largest result a command returns. */
const WINDOW_BYTES = 4 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 3_000;
const IDLE_CLOSE_MS = 30_000;
/** Commands can be silent for hours, so a dead connection only shows up through pings. */
const PING_INTERVAL_MS = 10_000;
/** Without a single byte. A ping's answer can wait behind megabytes on a slow line, so its own delay says nothing. */
const SILENCE_MS = 30_000;
/** How long to leave an endpoint alone after it could not be reached over HTTP/2. */
const UNREACHABLE_MS = 60_000;
/** Above the largest file the API returns in one response, in base64. */
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

/** The request certainly had no effect, so making it another way is safe. */
export class NotStarted extends Error {
	constructor(
		message: string,
		readonly code = "",
	) {
		super(message);
		this.name = "NotStarted";
	}
}
export class ResponseTooLarge extends Error {}

/** Received bytes in one growing buffer: the sender picks the chunk sizes, and a million tiny ones cost gigabytes. */
export class ByteBuffer {
	private store = Buffer.alloc(0);
	length = 0;

	append(chunk: Buffer): void {
		if (this.length + chunk.length > this.store.length) {
			const grown = Buffer.allocUnsafe(Math.max(1_024, chunk.length + 2 * this.length));
			this.view().copy(grown);
			this.store = grown;
		}
		chunk.copy(this.store, this.length);
		this.length += chunk.length;
	}
	/** Valid until the next change. */
	view(): Buffer {
		return this.store.subarray(0, this.length);
	}
	drop(count: number): void {
		this.store.copyWithin(0, count, this.length);
		this.length -= count;
	}
}

interface Connection {
	session: http2.ClientHttp2Session;
	ready: Promise<void>;
	streams: number;
	idle?: NodeJS.Timeout;
	ping?: NodeJS.Timeout;
}

const connections = new Map<string, Connection>();
const unreachable = new Map<string, number>();

function connectionTo(origin: string): Connection {
	const existing = connections.get(origin);
	if (existing && !existing.session.closed && !existing.session.destroyed) return existing;

	const session = http2.connect(origin, { settings: { initialWindowSize: WINDOW_BYTES, enablePush: false } });
	const ready = new Promise<void>((resolve, reject) => {
		let failure: Error | undefined;
		const timer = setTimeout(() => session.destroy(new Error(`no HTTP/2 connection within ${CONNECT_TIMEOUT_MS}ms`)), CONNECT_TIMEOUT_MS);
		const done = () => (clearTimeout(timer), resolve());
		session.once("connect", () => {
			session.setLocalWindowSize(WINDOW_BYTES);
			if (session.alpnProtocol === "h2") done();
		});
		// Without TLS only the peer's settings show that it speaks HTTP/2.
		session.once("remoteSettings", done);
		session.on("error", (e) => (failure ??= e));
		session.once("close", () => {
			clearTimeout(timer);
			clearTimeout(connection.idle);
			clearInterval(connection.ping);
			if (connections.get(origin) === connection) connections.delete(origin);
			reject(failure ?? new Error("connection closed"));
		});
	});
	ready.catch(() => {});
	const connection: Connection = { session, ready, streams: 0 };
	connections.set(origin, connection);
	rest(connection);
	return connection;
}

/** Keep an unused connection for the next call, without keeping the process alive for it. */
function rest(connection: Connection): void {
	clearInterval(connection.ping);
	connection.session.unref();
	connection.idle = setTimeout(() => connection.session.close(), IDLE_CLOSE_MS).unref();
}

function use(connection: Connection): void {
	if (connection.streams++ > 0) return;
	clearTimeout(connection.idle);
	const { session } = connection;
	session.ref();
	let received = -1;
	let heardAt = Date.now();
	const check = () => {
		if (session.destroyed) return;
		const now = session.socket.bytesRead;
		if (now !== received) [received, heardAt] = [now, Date.now()];
		else if (Date.now() - heardAt >= SILENCE_MS) return session.destroy(new Error("the connection stopped responding"));
		if (!session.closed) session.ping(() => {});
	};
	check(); // it may have died while unused
	connection.ping = setInterval(check, PING_INTERVAL_MS).unref();
}

function release(connection: Connection): void {
	if (--connection.streams === 0 && !connection.session.destroyed) rest(connection);
}

/** Connect ahead of the first call. Failing is fine: that call finds out for itself. */
export function warm(endpoint: string): void {
	try {
		if (!fetchUsesProxy()) connectionTo(new URL(endpoint).origin);
	} catch {
		/* not a usable endpoint */
	}
}

async function connected(origin: string, signal?: AbortSignal): Promise<Connection> {
	// Tunnelling through a proxy is not supported here.
	if (fetchUsesProxy()) throw new NotStarted("HTTP requests go through a proxy");
	if ((unreachable.get(origin) ?? 0) > Date.now()) throw new NotStarted(`${origin} was unreachable over HTTP/2 a moment ago`);
	unreachable.delete(origin);
	const connection = connectionTo(origin);
	let onAbort = () => {};
	const aborted = new Promise<void>((resolve) => (onAbort = resolve));
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		// An aborted caller finds out when it looks at its signal. The attempt goes on for others.
		await Promise.race([connection.ready, aborted]);
		return connection;
	} catch (e) {
		if (unreachable.size >= 1_000) unreachable.clear();
		unreachable.set(origin, Date.now() + UNREACHABLE_MS);
		throw new NotStarted((e as Error).message);
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

/** Open a stream on the endpoint's connection. Throws {@link NotStarted} when that is not possible, and `cancelled()` once the signal is aborted. */
export async function openStream(url: string, headers: http2.OutgoingHttpHeaders, cancelled: () => Error, signal?: AbortSignal): Promise<http2.ClientHttp2Stream> {
	const { origin, pathname } = new URL(url);
	if (signal?.aborted) throw cancelled();
	const connection = await connected(origin, signal);
	if (signal?.aborted) throw cancelled();
	let stream: http2.ClientHttp2Stream;
	try {
		stream = connection.session.request({ ":method": "POST", ":path": pathname, ...headers });
	} catch (e) {
		throw new NotStarted((e as Error).message);
	}
	use(connection);
	stream.on("error", () => {}); // without a listener it would end the process
	stream.once("close", () => release(connection));
	return stream;
}

export const wasRefused = (stream: http2.ClientHttp2Stream): boolean => stream.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;

export interface UnaryOptions {
	headers: Record<string, string>;
	body: string;
	budgetMs: number;
	signal?: AbortSignal;
	maxBodyBytes?: number;
	/** For error messages. */
	what: string;
	/** The whole call's budget, when this is one attempt of several. */
	statedBudgetMs?: number;
}

/** One request and its whole response, under one timeout. */
export async function postHttp2(url: string, { headers, body, budgetMs, signal, maxBodyBytes = MAX_RESPONSE_BYTES, what, statedBudgetMs = budgetMs }: UnaryOptions): Promise<{ status: number; headers: Headers; text: string }> {
	const deadline = Date.now() + budgetMs;
	const cancelled = () => clientAbort("cancelled", `${what} was cancelled by the MCP client before it returned.`);
	const stream = await openStream(url, { ...headers, "accept-encoding": "gzip" }, cancelled, signal);
	return new Promise((resolve, reject) => {
		let failure: Error | undefined;
		let head: http2.IncomingHttpHeaders = {};
		const payload = new ByteBuffer();
		const stop = (e: Error) => {
			failure ??= e;
			stream.close(http2.constants.NGHTTP2_CANCEL);
		};
		const tooLarge = () => new ResponseTooLarge(`${what} returned more than the expected ${maxBodyBytes} bytes.`);
		const onAbort = () => stop(cancelled());
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => stop(clientAbort("timeout", `${what} timed out after ${statedBudgetMs}ms with no response.`)), Math.max(1, deadline - Date.now()));
		let ended = false;
		stream.on("response", (h) => (head = h));
		stream.on("data", (chunk: Buffer) => {
			if (payload.length + chunk.length > maxBodyBytes) stop(tooLarge());
			else payload.append(chunk);
		});
		stream.on("end", () => (ended = true));
		stream.on("error", (e) => (failure ??= wasRefused(stream) && !head[":status"] ? new NotStarted(e.message) : e));
		stream.once("close", () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			const status = Number(head[":status"] ?? 0);
			if (failure || !ended || !status) return reject(failure ?? new Error(`${what}: the connection closed before the response arrived.`));
			try {
				const raw = payload.view();
				const text = (head["content-encoding"] === "gzip" ? gunzipSync(raw, { maxOutputLength: maxBodyBytes }) : raw).toString("utf8");
				resolve({ status, headers: new Headers(Object.entries(head).filter(([k]) => !k.startsWith(":")).map(([k, v]) => [k, String(v)])), text });
			} catch (e) {
				reject((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? tooLarge() : e);
			}
		});
		stream.end(body);
	});
}
