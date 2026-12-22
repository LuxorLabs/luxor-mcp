/**
 * TenkiClient — a client for the Luxor Agent Cloud API.
 *
 * The API is ConnectRPC (JSON over HTTP/1.1). Control-plane calls are
 * `POST {baseUrl}/tenki.sandbox.v1.SandboxService/{Method}`. File I/O goes to a
 * per-sandbox data-plane endpoint, authenticated with a short-lived session
 * certificate that the control plane mints.
 */

import { type ExecOptions, type ExecResult, headAndTail, parseCapture, planCapture, renderStream } from "./capture.js";
import { isApiKey } from "./env.js";

export type { ExecResult } from "./capture.js";

const CONTROL_SERVICE = "tenki.sandbox.v1.SandboxService";
const DATA_SERVICE = "tenki.sandbox.v1.SandboxSessionDataPlaneService";
const DEFAULT_BASE_URL = "https://api.luxor.ai";

const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8000;
// Rate-limit rejections happen before the server does any work, so they are
// safe to retry for EVERY method. (For ExecuteCommand this assumes the 429 is
// the API's own limiter rejecting the call before it ran — true for a
// ConnectRPC-shaped 429; an intermediary that already forwarded the request
// would re-run the command.)
const RATE_LIMIT_CODES = new Set(["rate_limited", "ratelimited", "resource_exhausted", "resourceexhausted"]);
// Methods that must never double-apply: retrying one that half-applied could
// boot and bill a second sandbox, publish twice, or re-run a command. The
// policy is a deny-list shaped by that risk — everything else (reads, and
// teardown like Terminate*/Delete*/Detach*, where a repeat lands in the same
// state, worst case a harmless "not found") retries transient failures.
// Skipping a teardown retry is the expensive mistake: runCode's finally
// swallows terminate errors, so a transient blip would silently leave a
// billing sandbox running.
const NON_IDEMPOTENT_METHOD = /^(Create|Build|Publish|Resume|Extend|Fork|ExecuteCommand)/;
// Data-plane methods safe to retry: read-shaped only. A retried Remove that
// had actually applied would surface a spurious "not found" for an op that
// succeeded.
const DATA_RETRYABLE_METHOD = /^(Read|Stat|List|Get)/;
const RETRY_AFTER_CAP_MS = 30_000;

// Every fetch carries a timeout so a hung connection fails the tool call with a
// clear error instead of blocking it forever (see TenkiClientOptions).
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_EXEC_TIMEOUT_MS = 630_000; // runCode's 600s hard cap + margin
const EXEC_TIMEOUT_MARGIN_MS = 30_000; // headroom over a command's own timeout
const CREATE_WAIT_READY_TIMEOUT_MS = 90_000; // server holds wait_ready up to 60s + margin
/** Our in-guest `timeout` should fire before the API's deadline, which loses partial output. */
const API_TIMEOUT_GRACE_SECONDS = 5;
const OWNER_TTL_MS = 300_000;
/** Largest stream pulled whole when a command was killed before it could pack its own output. */
const MAX_FALLBACK_READ_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_HEADER_BYTES = 4_096;

/**
 * Methods whose RPC does not return until a long storage/VM operation finishes,
 * so the 30s default is far too short. A timeout on these is worse than slow:
 * the operation completes server-side anyway, so the caller is told it failed
 * while a snapshot (or a paused VM holding a multi-GB pause snapshot) has in
 * fact been created — an orphaned resource whose id the caller never sees.
 *
 * Deliberately limited to the two methods MEASURED to block: CreateSnapshot
 * (47s observed here; 30s+ elsewhere, with the snapshot ready ~7s in) and
 * PauseSession (41s observed; the pause itself finished ~7s in). Async methods
 * that return a handle immediately are NOT listed even though they start long
 * jobs — BuildTemplate returns PENDING in ~535ms and PublishRegistryImage in
 * ~278ms, so giving them a 10-minute budget would only delay a genuinely hung
 * call. Their orphan-on-timeout hazard is real but needs idempotency, not a
 * bigger timeout.
 *
 * ForkSession holds until its snapshot is READY and every child exists (and is
 * RUNNING with wait); if the caller disconnects first the server terminates the
 * children it could not deliver, so a short budget would destroy the fork.
 *
 * ResumeSession (since tenki-app #6486, sandbox-engine v2.35.0) holds until the
 * session leaves RESUMING. The server's wait has no deadline of its own, and
 * the restore it waits on runs detached for up to 6 minutes
 * (resumeDispatchDetachedTimeout), so a 30s budget reports a slow but
 * successful resume as failed.
 */
const SLOW_METHOD = /^(CreateSnapshot|PauseSession|ForkSession|ResumeSession)$/;

/** The API answered with an error. */
export class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string,
		readonly details: unknown[] = [],
	) {
		super(message);
		this.name = "ApiError";
	}
}

class ResponseTooLarge extends Error {}

/** For a body whose size a sandbox controls: stop at the size it should have. */
async function textUpTo(res: Response, max: number, what: string): Promise<string> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	for await (const chunk of res.body ?? []) {
		size += chunk.length;
		if (size > max) throw new ResponseTooLarge(`${what} returned more than the expected ${max} bytes.`);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/**
 * True when the call ended on THIS side — the client's deadline or an MCP-side
 * cancel — so the server never answered and the operation may still complete.
 * A server error never carries the marker, even when its message says "timed out".
 */
export function isClientAbort(e: unknown): boolean {
	return typeof (e as { clientAbort?: unknown })?.clientAbort === "string";
}
const DEFAULT_SLOW_TIMEOUT_MS = 600_000;

// Session-credential cache lifetime handling: a credential whose expiry the API
// omits (or that we cannot parse) is assumed valid only briefly — never forever —
// and a known expiry is refreshed early so an in-flight call cannot straddle it.
// The assumed lifetime can be generous because a stale certificate is recovered
// by the 401 invalidate-and-re-mint path rather than by cache expiry alone.
const DEFAULT_CRED_TTL_MS = 300_000;
const CRED_EXPIRY_SKEW_MS = 30_000;
const MIN_CRED_TTL_MS = 5_000; // floor for the skewed expiry of a short-lived credential

export type Language = "shell" | "python" | "javascript";

interface CachedCredential {
	endpoint: string;
	token: string;
	/** Epoch ms after which the entry is considered stale (always finite). */
	expiresAt: number;
}

interface Owner {
	ownerType?: string;
	ownerId?: string;
	workspaceId?: string;
}

/** What a client has learnt and may reuse. Shared only between clients acting for the same user, workspace and app. */
export class ClientCache {
	readonly credentials = new Map<string, CachedCredential>();
	readonly inflight = new Map<string, Promise<CachedCredential>>();
	owner?: { value: Promise<Owner>; expiresAt: number };
}

export interface TenkiClientOptions {
	/** Timeout for unary control/data-plane calls (default 30s). */
	timeoutMs?: number;
	/** Timeout for ExecuteCommand when the command itself has no timeout (default 630s). */
	execTimeoutMs?: number;
	/** Timeout for long storage/VM operations — see SLOW_METHOD (default 600s). */
	slowTimeoutMs?: number;
	/** Assumed session-credential lifetime when the API returns no parseable expiry (default 5min). */
	credTtlMs?: number;
	/** Workspace selected by an upstream delegated authorization grant. */
	workspaceId?: string;
	/** Supplies a short-lived Bearer credential for hosted delegated calls. */
	bearerTokenProvider?: () => string | Promise<string>;
	cache?: ClientCache;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function safeJson(text: string): Record<string, unknown> | undefined {
	try {
		const p: unknown = JSON.parse(text);
		return typeof p === "object" && p !== null ? (p as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The auth header is chosen by token prefix (verbatim from the SDK's auth.ts):
 * `lx_`/`tk_` → Bearer, `ory_st_` → X-Session-Token, otherwise a `tenki_session` cookie.
 */
function authHeaders(token: string): Record<string, string> {
	const t = token.trim();
	// fetch would refuse it too, but with a message that quotes the credential.
	if (/[^\x21-\x7e]/.test(t)) throw new Error("The credential contains a space, line break or non-ASCII character. Set it again and restart the server.");
	if (isApiKey(t)) return { Authorization: `Bearer ${t}` };
	if (t.startsWith("ory_st_")) return { "X-Session-Token": t };
	return { Cookie: `tenki_session=${t}` };
}

const INTERPRETERS: Record<Language, { file: string; command: string }> = {
	shell: { file: "main.sh", command: "sh" },
	python: { file: "main.py", command: "python3" },
	javascript: { file: "main.js", command: "node" },
};

/** Cleanup no caller waited for. Shared, because a hosted server makes a client per request. */
const pending = new Set<Promise<unknown>>();

/** Wait for that cleanup, including any started meanwhile. */
export async function settle(): Promise<void> {
	while (pending.size) await Promise.allSettled(pending);
}

export class TenkiClient {
	private readonly baseUrl: string;
	private readonly cache: ClientCache;
	private readonly timeoutMs: number;
	private readonly execTimeoutMs: number;
	private readonly slowTimeoutMs: number;
	private readonly credTtlMs: number;
	private readonly workspaceId?: string;
	private readonly bearerTokenProvider?: () => string | Promise<string>;

	constructor(private readonly token: string, baseUrl: string = DEFAULT_BASE_URL, opts: TenkiClientOptions = {}) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.execTimeoutMs = opts.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
		this.slowTimeoutMs = opts.slowTimeoutMs ?? DEFAULT_SLOW_TIMEOUT_MS;
		this.credTtlMs = opts.credTtlMs ?? DEFAULT_CRED_TTL_MS;
		this.workspaceId = opts.workspaceId?.trim() || undefined;
		this.bearerTokenProvider = opts.bearerTokenProvider;
		this.cache = opts.cache ?? new ClientCache();
	}

	private background(work: Promise<unknown>): void {
		const tracked = work.catch(() => {}).finally(() => pending.delete(tracked));
		pending.add(tracked);
	}

	private async controlAuthHeaders(): Promise<Record<string, string>> {
		if (this.bearerTokenProvider) return { Authorization: `Bearer ${await this.bearerTokenProvider()}` };
		return authHeaders(this.token);
	}

	/**
	 * ExecuteCommand blocks until the command finishes, so its timeout follows
	 * the command's own timeout (plus margin) instead of the unary default.
	 */
	private timeoutFor(method: string, body: Record<string, unknown>): number {
		// With `async: true` these RPCs return once the work is accepted, so the
		// long storage budget would only delay a genuinely hung call.
		if (SLOW_METHOD.test(method)) return body.async === true ? this.timeoutMs : this.slowTimeoutMs;
		// The first create from a container image also pulls and converts it, which takes minutes.
		if (method === "CreateSession" && body.containerImage) return this.slowTimeoutMs;
		// CreateSession{waitReady} is held server-side for up to 60s (createWaitReadyMaxWait);
		// a 30s client budget would abort a slow boot and orphan the (billing) sandbox.
		if (method === "CreateSession" && body.waitReady === true) return Math.max(this.timeoutMs, CREATE_WAIT_READY_TIMEOUT_MS);
		if (method !== "ExecuteCommand") return this.timeoutMs;
		const t = typeof body.timeout === "string" ? Number.parseInt(body.timeout, 10) : Number.NaN; // "30s"
		return Number.isFinite(t) && t > 0 ? t * 1000 + EXEC_TIMEOUT_MARGIN_MS : this.execTimeoutMs;
	}

	/**
	 * fetch + full body read under ONE timeout, with a readable error instead of
	 * a bare AbortError. Reading the body inside the guarded section matters: a
	 * response whose headers arrive but whose body stalls must fail with the
	 * same friendly, retryable timeout as a connection that never responds.
	 */
	private async fetchTextWithTimeout(
		url: string,
		init: RequestInit,
		deadline: number,
		budgetMs: number,
		what: string,
		cancel?: AbortSignal,
		maxBodyBytes?: number,
	): Promise<{ ok: boolean; status: number; headers: Headers; text: string }> {
		const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
		try {
			const res = await fetch(url, { ...init, signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout });
			const text = maxBodyBytes === undefined ? await res.text() : await textUpTo(res, maxBodyBytes, what);
			return { ok: res.ok, status: res.status, headers: res.headers, text };
		} catch (e) {
			const name = (e as Error)?.name;
			if (cancel?.aborted && !timeout.aborted) {
				throw Object.assign(new Error(`${what} was cancelled by the MCP client before it returned.`), { clientAbort: "cancelled" });
			}
			if (name === "TimeoutError" || name === "AbortError") {
				throw Object.assign(new Error(`${what} timed out after ${budgetMs}ms with no response.`), { clientAbort: "timeout" });
			}
			throw e;
		}
	}

	/**
	 * Retry policy: rate limits always; `unavailable` and gateway-shaped
	 * 502/503/504 (load balancers and CDNs return these with an HTML or empty
	 * body, no ConnectRPC code) for every method that cannot double-apply.
	 * For a method that cannot double-apply, a Connect `resource_exhausted` (the
	 * handler's own quota or limit check; edge rate limits arrive as an uncoded
	 * 429) or any rejection carrying error details (a fork's partial snapshot and
	 * children) means the handler ran, so it is never retried.
	 */
	private shouldRetry(method: string, status: number, code: string, hasDetails: boolean): boolean {
		const handlerRan = hasDetails || code === "resource_exhausted" || code === "resourceexhausted";
		if (handlerRan && NON_IDEMPOTENT_METHOD.test(method)) return false;
		if (status === 429 || RATE_LIMIT_CODES.has(code)) return true;
		const transient = code === "unavailable" || status === 502 || status === 503 || status === 504;
		return transient && !NON_IDEMPOTENT_METHOD.test(method);
	}

	/** Exponential backoff with half-jitter; a Retry-After header (seconds) wins, capped. */
	private backoffMs(attempt: number, retryAfter: string | null): number {
		const ra = retryAfter ? Number.parseInt(retryAfter, 10) : Number.NaN;
		if (Number.isFinite(ra) && ra >= 0) return Math.min(ra * 1000, RETRY_AFTER_CAP_MS);
		const base = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
		return base / 2 + Math.random() * (base / 2);
	}

	/**
	 * Unary control-plane call. The WHOLE call — every attempt plus every
	 * backoff sleep — draws from one shared deadline (the method's timeout), so
	 * retries can never stack past it: an MCP client's own 60s default would
	 * otherwise give up before our per-attempt timeouts did. Rate-limit
	 * rejections retry with jittered backoff (honoring Retry-After); transient
	 * `unavailable`/gateway errors AND transport-level failures (timeout,
	 * connection reset, DNS) retry for every method that cannot double-apply.
	 * `service` defaults to SandboxService; pass another fully-qualified ConnectRPC
	 * service (e.g. the SSH gateway service) for methods hosted elsewhere.
	 * `cancel` (the MCP request's abort signal) drops the HTTP request when the
	 * MCP client gives up, so the API sees the disconnect; a cancelled call is
	 * never retried.
	 */
	async control(
		method: string,
		body: Record<string, unknown> = {},
		service: string = CONTROL_SERVICE,
		cancel?: AbortSignal,
	): Promise<Record<string, any>> {
		const url = `${this.baseUrl}/${service}/${method}`;
		const budget = this.timeoutFor(method, body ?? {});
		const deadline = Date.now() + budget;
		for (let attempt = 0; ; attempt++) {
			let res: { ok: boolean; status: number; headers: Headers; text: string };
			// Asked for per attempt: a hosted caller's credential lives for about a minute.
			const auth = await this.controlAuthHeaders();
			try {
				res = await this.fetchTextWithTimeout(
					url,
					{
						method: "POST",
						headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1", ...auth },
						body: JSON.stringify(body ?? {}),
					},
					deadline,
					budget,
					method,
					cancel,
				);
			} catch (e) {
				// Transport failure: the request may or may not have reached the
				// server, so only methods that cannot double-apply are retried.
				if (attempt < MAX_RETRIES && !cancel?.aborted && !NON_IDEMPOTENT_METHOD.test(method)) {
					const wait = this.backoffMs(attempt, null);
					if (Date.now() + wait < deadline) {
						await sleep(wait);
						continue;
					}
				}
				throw e;
			}
			if (res.ok) return JSON.parse(res.text) as Record<string, any>;

			const parsed = safeJson(res.text);
			const code = typeof parsed?.code === "string" ? parsed.code.toLowerCase() : "";
			const details = Array.isArray(parsed?.details) ? (parsed.details as unknown[]) : [];
			if (attempt < MAX_RETRIES && this.shouldRetry(method, res.status, code, details.length > 0)) {
				const wait = this.backoffMs(attempt, res.headers.get("retry-after"));
				if (Date.now() + wait < deadline) {
					await sleep(wait);
					continue;
				}
			}
			const msg = (parsed?.message as string) || res.text || `HTTP ${res.status}`;
			// Connect error details (type, value, optional protojson `debug`) carry partial results, e.g. a failed fork's snapshot.
			throw new ApiError(`${method} failed (${res.status}${code ? ` ${code}` : ""}): ${msg}`, res.status, code, details);
		}
	}

	/**
	 * Mint (and cache per session) the data-plane endpoint + session certificate.
	 * A credential with no parseable expiry is cached for credTtlMs — never
	 * forever — and a known expiry is shortened by a skew so an in-flight call
	 * can't straddle the real expiry. Minting is single-flight: concurrent data
	 * calls on a cold cache share one mint instead of each paying a
	 * control-plane round trip for its own certificate.
	 */
	private async credentialFor(sessionId: string): Promise<CachedCredential> {
		const cached = this.cache.credentials.get(sessionId);
		if (cached && cached.expiresAt > Date.now()) return cached;

		const inflight = this.cache.inflight.get(sessionId);
		if (inflight) return inflight;
		const mint = this.mintCredential(sessionId).finally(() => this.cache.inflight.delete(sessionId));
		this.cache.inflight.set(sessionId, mint);
		return mint;
	}

	private async mintCredential(sessionId: string): Promise<CachedCredential> {
		return this.storeCredential(sessionId, await this.control("CreateSessionCredential", { sessionId }));
	}

	/** Forget a sandbox's endpoint and certificate, e.g. because it may come back on another host. */
	forgetCredential(sessionId: string): void {
		this.cache.credentials.delete(sessionId);
	}

	private storeCredential(sessionId: string, resp: Record<string, any>): CachedCredential {
		const cred = (resp.credential as Record<string, any>) ?? resp;
		const token = (cred.credential ?? cred.token) as string;
		const endpoint = (resp.dataPlaneEndpoint ?? resp.data_plane_endpoint ?? resp.routeStatus?.endpoint) as
			| string
			| undefined;

		let expiresAt = Date.now() + this.credTtlMs;
		const raw = cred.expiresAt ?? cred.expires_at;
		if (typeof raw === "string") {
			const p = Date.parse(raw);
			if (!Number.isNaN(p)) {
				// Floor the skewed expiry so a short-lived credential (< skew) is
				// still cached briefly instead of the cache being disabled outright.
				// An ALREADY-expired credential is not cached at all (expiresAt 0):
				// flooring it would serve a known-dead cert from cache, turning
				// every data call into a guaranteed 401 → re-mint round trip.
				expiresAt = p > Date.now() ? Math.max(p - CRED_EXPIRY_SKEW_MS, Date.now() + MIN_CRED_TTL_MS) : 0;
			}
		}
		const entry: CachedCredential = { endpoint: endpoint ?? "", token, expiresAt };
		for (const [id, c] of this.cache.credentials) if (c.expiresAt <= Date.now()) this.cache.credentials.delete(id);
		this.cache.credentials.set(sessionId, entry);
		return entry;
	}

	/**
	 * Unary data-plane call. The inner request is wrapped as
	 * `{ request: { sessionId, ...request } }`. This is the path behind every
	 * file tool AND how tenki_exec reads back its own output, so it gets the
	 * same treatment as the control plane: one shared deadline, rate limits
	 * retried for every method, transient/gateway/transport failures retried
	 * for read-shaped methods. A stale-certificate failure (401/unauthenticated
	 * — the cert may have expired server-side regardless of its stated expiry)
	 * invalidates the cache and re-mints once; permission_denied is NOT an auth
	 * failure — a denied path is a normal user error a fresh cert can never
	 * fix, so re-minting would waste a control-plane round trip per denied call.
	 */
	async data(sessionId: string, method: string, request: Record<string, unknown> = {}, signal?: AbortSignal, maxBodyBytes?: number): Promise<Record<string, any>> {
		const deadline = Date.now() + this.timeoutMs;
		let reminted = false;
		for (let attempt = 0; ; ) {
			const cred = await this.credentialFor(sessionId);
			if (!cred.endpoint) {
				throw new Error(`Could not resolve the data-plane endpoint for session ${sessionId}.`);
			}
			const url = `${cred.endpoint.replace(/\/+$/, "")}/${DATA_SERVICE}/${method}`;
			let res: { ok: boolean; status: number; headers: Headers; text: string };
			try {
				res = await this.fetchTextWithTimeout(
					url,
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"Connect-Protocol-Version": "1",
							"x-tenki-session-cert": cred.token,
						},
						body: JSON.stringify({ request: { sessionId, ...request } }),
					},
					deadline,
					this.timeoutMs,
					method,
					signal,
					maxBodyBytes,
				);
			} catch (e) {
				if (attempt < MAX_RETRIES && !signal?.aborted && !(e instanceof ResponseTooLarge) && DATA_RETRYABLE_METHOD.test(method)) {
					const wait = this.backoffMs(attempt++, null);
					if (Date.now() + wait < deadline) {
						await sleep(wait);
						continue;
					}
				}
				throw e;
			}
			if (res.ok) {
				const wrapped = JSON.parse(res.text) as Record<string, any>;
				return (wrapped.response as Record<string, any>) ?? wrapped;
			}
			const parsed = safeJson(res.text);
			const code = typeof parsed?.code === "string" ? parsed.code.toLowerCase() : "";
			// A sandbox that was resumed elsewhere leaves the cached endpoint pointing at a host that does not know it.
			const stale = res.status === 401 || code === "unauthenticated" || (code === "not_found" && /session/i.test(String(parsed?.message ?? "")));
			if (stale && !reminted) {
				reminted = true;
				this.cache.credentials.delete(sessionId);
				continue; // re-mint doesn't consume a retry attempt
			}
			const transient = code === "unavailable" || res.status === 502 || res.status === 503 || res.status === 504;
			// Shares its code with rate limits, but the same read can never succeed.
			const tooLarge = /too large/i.test(String(parsed?.message ?? ""));
			const retryable =
				(!tooLarge && (res.status === 429 || RATE_LIMIT_CODES.has(code))) || (transient && DATA_RETRYABLE_METHOD.test(method));
			if (attempt < MAX_RETRIES && retryable) {
				const wait = this.backoffMs(attempt++, res.headers.get("retry-after"));
				if (Date.now() + wait < deadline) {
					await sleep(wait);
					continue;
				}
			}
			throw new ApiError(`${method} failed (${res.status}${code ? ` ${code}` : ""}): ${(parsed?.message as string) || res.text}`, res.status, code);
		}
	}

	/**
	 * Resolve the calling identity + a default workspace for CreateSession and
	 * other workspace-scoped calls. (Projects were removed from the API — the
	 * proto reserves every project_id field and WhoAmI no longer lists projects —
	 * so there is nothing narrower than a workspace to resolve.)
	 *
	 * CreateSession validates owner_type ∈ {SERVICE, USER} and requires a
	 * non-empty owner_id, but derives the real owner from the authenticated
	 * identity server-side. WhoAmI can return other owner types (e.g. WORKSPACE
	 * for workspace-scoped keys), which the validator rejects — so for those we
	 * send the same placeholder the first-party SDKs hardcode ("SERVICE"/"self").
	 */
	async resolveOwner(): Promise<Owner> {
		const cached = this.cache.owner;
		if (cached && cached.expiresAt > Date.now()) return cached.value;
		const value = this.fetchOwner();
		const entry = { value, expiresAt: Date.now() + OWNER_TTL_MS };
		this.cache.owner = entry;
		value.catch(() => {
			if (this.cache.owner === entry) this.cache.owner = undefined;
		});
		return value;
	}

	private async fetchOwner(): Promise<Owner> {
		const resp = await this.control("WhoAmI", {});
		const workspaces: any[] = Array.isArray(resp.workspaces) ? resp.workspaces : [];
		const ws = this.workspaceId
			? workspaces.find((candidate) => (candidate?.workspaceId ?? candidate?.id) === this.workspaceId)
			: workspaces[0];
		let ownerType = resp.ownerType as string | undefined;
		let ownerId = resp.ownerId as string | undefined;
		// Substitute the placeholder only when WhoAmI returned a type CreateSession
		// rejects. When ownerType is absent entirely, leave it absent — callers omit
		// the owner fields and the server derives the owner from the identity.
		if (ownerType && ownerType !== "USER" && ownerType !== "SERVICE") {
			ownerType = "SERVICE";
			ownerId = "self";
		}
		return {
			ownerType,
			ownerId,
			workspaceId: this.workspaceId ?? ws?.workspaceId ?? ws?.id,
		};
	}

	/**
	 * CreateSession. The response already carries the data-plane credential, so
	 * the first file or exec call skips a mint. `waitReady` is bounded by the
	 * server, so the session can still be booting; see {@link untilRunning}.
	 */
	async createSession(body: Record<string, unknown>, signal?: AbortSignal): Promise<{ session: Record<string, any>; warnings: unknown[] }> {
		const name = typeof body.name === "string" ? ` named ${JSON.stringify(body.name)}` : "";
		let resp: Record<string, any>;
		try {
			resp = await this.control("CreateSession", body, undefined, signal);
		} catch (e) {
			if (e instanceof Error && isClientAbort(e)) e.message += ` The sandbox${name} may still start and bill: list sandboxes and terminate it if it is there.`;
			throw e;
		}
		const session = (resp.session as Record<string, any>) ?? resp;
		const id = (session.id ?? resp.sessionId) as string | undefined;
		if (!id) throw new Error("CreateSession returned no sandbox id.");
		if (resp.credential && (resp.dataPlaneEndpoint ?? resp.data_plane_endpoint)) this.storeCredential(id, resp);
		return { session: { ...session, id }, warnings: Array.isArray(resp.warnings) ? resp.warnings : [] };
	}

	async untilRunning(session: Record<string, any>, signal?: AbortSignal): Promise<Record<string, any>> {
		return String(session.state ?? "").includes("RUNNING") ? session : this.waitForState(session.id as string, "RUNNING", { signal });
	}

	/** Poll GetSession until it reaches (or passes into) the target state. */
	async waitForState(
		sessionId: string,
		target = "RUNNING",
		{ timeoutMs = 180_000, intervalMs = 1000, signal }: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
	): Promise<Record<string, any>> {
		const deadline = Date.now() + timeoutMs;
		for (let wait = Math.min(250, intervalMs); ; wait = Math.min(wait * 1.5, intervalMs)) {
			const resp = await this.control("GetSession", { sessionId }, undefined, signal);
			const session = (resp.session as Record<string, any>) ?? resp;
			const state = String(session.state ?? "");
			if (state.includes(target)) return session;
			if (["TERMINATED", "ERROR", "FAILED"].some((s) => state.includes(s))) {
				throw new Error(`Sandbox ${sessionId} entered ${state} while waiting for ${target}${session.terminalError ? `: ${session.terminalError}` : ""}.`);
			}
			if (Date.now() > deadline) {
				throw new Error(`Timed out waiting for sandbox ${sessionId} to reach ${target} (last state: ${state}).`);
			}
			await sleep(wait);
		}
	}

	/** A file's raw bytes. The data plane's ReadFile has no range support, so this is always the whole file. */
	async readFileBytes(sessionId: string, path: string, opts: { maxBytes?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
		const maxBody = opts.maxBytes === undefined ? undefined : Math.ceil((opts.maxBytes * 4) / 3) + 1024; // base64 in JSON
		const resp = await this.data(sessionId, "ReadFile", { path }, opts.signal, maxBody);
		const content = (resp.content ?? resp.data ?? resp.file?.content ?? "") as string;
		return content ? Buffer.from(content, "base64") : Buffer.alloc(0);
	}

	async readTextFile(sessionId: string, path: string): Promise<string> {
		return (await this.readFileBytes(sessionId, path)).toString("utf8");
	}

	async writeTextFile(sessionId: string, path: string, text: string, signal?: AbortSignal): Promise<Record<string, any>> {
		const content = Buffer.from(text, "utf8").toString("base64");
		return this.data(sessionId, "WriteFile", { path, content }, signal);
	}

	/**
	 * Run a command and return its exit code and output. See capture.ts for how
	 * output gets back. Truncation does not affect `ok`; failing to read the
	 * output does, because empty streams next to exit 0 would look like success.
	 */
	async execCaptured(sessionId: string, command: string, opts: ExecOptions = {}, signal?: AbortSignal): Promise<ExecResult> {
		const plan = planCapture(command, opts);
		const timeout = opts.timeoutSeconds ? { timeout: `${opts.timeoutSeconds + API_TIMEOUT_GRACE_SECONDS}s` } : {};
		// Minted alongside the command, so a cold cache costs no extra round trip. Errors surface on the read.
		this.credentialFor(sessionId).catch(() => {});
		const resp = await this.control(
			"ExecuteCommand",
			{ sessionId, command: "sh", args: plan.argv, env: plan.env, ...timeout },
			undefined,
			signal,
		);
		const execution = (resp.execution as Record<string, any>) ?? resp;
		// proto3 omits zero values, so an absent code is 0; an unparseable one must not pass for success.
		const rawExit = Number(execution.exitCode ?? 0);
		const exitCode = Number.isFinite(rawExit) ? Math.trunc(rawExit) : -1;
		const apiTimedOut = String(execution.status ?? "").includes("TIMED_OUT");

		let captured: ReturnType<typeof parseCapture>;
		let captureError: string | undefined;
		try {
			const file = await this.readFileBytes(sessionId, plan.resultPath, { maxBytes: 2 * plan.cap + MAX_CAPTURE_HEADER_BYTES, signal }).catch((e: unknown) => {
				if (e instanceof ApiError && (e.code === "not_found" || e.status === 404)) return undefined;
				throw e;
			});
			captured = (file && parseCapture(file, plan.cap)) ?? (await this.readUnpacked(sessionId, plan));
		} catch (e) {
			captureError = (e as Error).message;
		}
		const out = captured ?? { exitCode, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutTotal: 0, stderrTotal: 0, home: "" };
		const outTruncated = out.stdoutTotal > plan.cap;
		const errTruncated = out.stderrTotal > plan.cap;
		const at = (path: string) => (out.home ? `${out.home}${path.slice(path.lastIndexOf("/"))}` : path);
		this.background(this.removeQuietly(sessionId, [plan.resultPath, ...(out.home ? [] : [...(outTruncated ? [] : [plan.outPath]), ...(errTruncated ? [] : [plan.errPath])])]));

		return {
			exitCode,
			ok: exitCode === 0 && !captureError,
			stdout: renderStream(out.stdout, out.stdoutTotal, plan.cap, at(plan.outPath)),
			stderr: renderStream(out.stderr, out.stderrTotal, plan.cap, at(plan.errPath)),
			...(apiTimedOut || out.timedOut ? { timedOut: true } : {}),
			...(captureError ? { captureError } : {}),
			...(outTruncated ? { stdoutTruncated: true, stdoutPath: at(plan.outPath) } : {}),
			...(errTruncated ? { stderrTruncated: true, stderrPath: at(plan.errPath) } : {}),
		};
	}

	/** The wrapper was killed before it packed the output: read the stream files it left behind. */
	private async readUnpacked(sessionId: string, plan: { outPath: string; errPath: string; cap: number }) {
		const read = async (path: string) => {
			const size = Number((await this.data(sessionId, "Stat", { path })).size ?? 0);
			if (size > MAX_FALLBACK_READ_BYTES) throw new Error(`output is ${size} bytes; read it in the sandbox at ${path}`);
			const bytes = await this.readFileBytes(sessionId, path);
			return { bytes: headAndTail(bytes, plan.cap), total: bytes.length };
		};
		const [out, err] = await Promise.all([read(plan.outPath), read(plan.errPath)]);
		return { exitCode: -1, timedOut: false, stdout: out.bytes, stderr: err.bytes, stdoutTotal: out.total, stderrTotal: err.total, home: "" };
	}

	private async removeQuietly(sessionId: string, paths: string[]): Promise<void> {
		await Promise.allSettled(paths.map((path) => this.data(sessionId, "Remove", { path })));
	}

	/**
	 * Boot a throwaway sandbox, run code, return its output, terminate it.
	 * Small and short-lived by construction, so if the terminate is lost the
	 * sandbox is paused within minutes.
	 */
	async runCode(
		language: Language,
		code: string,
		opts: { env?: Record<string, string>; timeoutSeconds?: number; maxOutputBytes?: number } = {},
		signal?: AbortSignal,
	): Promise<ExecResult> {
		// Shutdown waits for this call too, so that it gets to terminate its sandbox.
		let finished = () => {};
		this.background(new Promise<void>((resolve) => (finished = resolve)));
		let sessionId: string | undefined;
		try {
			const owner = await this.resolveOwner();
			const lifetime = Math.max(600, (opts.timeoutSeconds ?? 0) + 120);
			const { session } = await this.createSession(
				{ cpuCores: 1, memoryMb: 1024, maxDuration: `${lifetime}s`, idleTimeoutMinutes: 5, waitReady: true, ...owner, ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}) },
				signal,
			);
			sessionId = session.id as string;
			await this.untilRunning(session, signal);
			const { file, command } = INTERPRETERS[language];
			await this.writeTextFile(sessionId, file, code, signal);
			const { stdoutPath, stderrPath, ...result } = await this.execCaptured(sessionId, command, { args: [file], ...opts }, signal);
			// The full output dies with the sandbox, so do not point at it.
			const gone = (text: string, path?: string) => (path ? text.replace(`; full output in the sandbox at ${path}`, "") : text);
			return { ...result, stdout: gone(result.stdout, stdoutPath), stderr: gone(result.stderr, stderrPath) };
		} finally {
			if (sessionId) this.background(this.control("TerminateSession", { sessionId }));
			finished();
		}
	}
}
