/**
 * TenkiClient — a client for the Luxor Agent Cloud API.
 *
 * The API is ConnectRPC (JSON over HTTP/1.1). Control-plane calls are
 * `POST {baseUrl}/tenki.sandbox.v1.SandboxService/{Method}`. File I/O and
 * commands go to a per-sandbox data-plane endpoint, authenticated with a
 * short-lived session certificate that the control plane mints.
 */

import type { ExecOptions, ExecResult } from "./capture.js";
import { isApiKey } from "./env.js";
import { ApiError, clientAbort, isClientAbort } from "./errors.js";
import { execCaptured, type Language, runCode } from "./exec.js";
import { NotStarted, postHttp2, ResponseTooLarge, warm } from "./http2.js";

export type { ExecResult } from "./capture.js";
export { ApiError, isClientAbort } from "./errors.js";
export type { Language } from "./exec.js";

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
const OWNER_TTL_MS = 300_000;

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

/** Where a redirected call may go: the same origin, or its https version. Anywhere else would be handed the credential and the request. */
function allowedRedirect(from: string, res: Response): string | undefined {
	const location = res.headers.get("location");
	if ((res.status !== 307 && res.status !== 308) || !location || !URL.canParse(location, from)) return undefined;
	const [source, target] = [new URL(from), new URL(location, from)];
	const upgraded = source.protocol === "http:" && target.protocol === "https:" && source.host === target.host;
	return target.origin === source.origin || upgraded ? target.href : undefined;
}

/** The caller's login is no longer valid, so asking again cannot help. */
export class LoginRejected extends Error {}

const DEFAULT_SLOW_TIMEOUT_MS = 600_000;

// Session-credential cache lifetime handling: a credential whose expiry the API
// omits (or that we cannot parse) is assumed valid only briefly — never forever —
// and a known expiry is refreshed early so an in-flight call cannot straddle it.
// The assumed lifetime can be generous because a stale certificate is recovered
// by the 401 invalidate-and-re-mint path rather than by cache expiry alone.
const DEFAULT_CRED_TTL_MS = 300_000;
const CRED_EXPIRY_SKEW_MS = 30_000;
const MIN_CRED_TTL_MS = 5_000; // floor for the skewed expiry of a short-lived credential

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

	/** Work no caller waits for, but a stopping server does. */
	background(work: Promise<unknown>): void {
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
	timeoutFor(method: string, body: Record<string, unknown>): number {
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
			const request: RequestInit = { ...init, redirect: "manual", signal: cancel ? AbortSignal.any([timeout, cancel]) : timeout };
			let res = await fetch(url, request);
			const next = allowedRedirect(url, res);
			if (next) {
				await res.body?.cancel();
				res = await fetch(next, request);
			}
			const text = maxBodyBytes === undefined ? await res.text() : await textUpTo(res, maxBodyBytes, what);
			return { ok: res.ok, status: res.status, headers: res.headers, text };
		} catch (e) {
			const name = (e as Error)?.name;
			if (cancel?.aborted && !timeout.aborted) {
				throw clientAbort("cancelled", `${what} was cancelled by the MCP client before it returned.`);
			}
			if (name === "TimeoutError" || name === "AbortError") {
				throw clientAbort("timeout", `${what} timed out after ${budgetMs}ms with no response.`);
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
			try {
				// Asked for per attempt: a hosted caller's credential lives for about a minute.
				const auth = await this.controlAuthHeaders();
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
				if (attempt < MAX_RETRIES && !cancel?.aborted && !(e instanceof LoginRejected) && !NON_IDEMPOTENT_METHOD.test(method)) {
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
			const redirected = res.status >= 300 && res.status < 400 && "the API endpoint redirects somewhere this server does not follow; check LUXOR_API_ENDPOINT";
			const msg = redirected || (parsed?.message as string) || res.text || `HTTP ${res.status}`;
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
	async credentialFor(sessionId: string): Promise<CachedCredential> {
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
		// The API ends certificates in a newline, which HTTP/2 does not allow in a header.
		const token = String(cred.credential ?? cred.token ?? "").trim();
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
	 * file tool, so it gets the same treatment as the control plane: one shared deadline, rate limits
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
				const headers = { "Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-tenki-session-cert": cred.token };
				const body = JSON.stringify({ request: { sessionId, ...request } });
				res = await postHttp2(url, { headers, body, budgetMs: Math.max(1, deadline - Date.now()), statedBudgetMs: this.timeoutMs, signal, maxBodyBytes, what: method })
					.then((r) => ({ ...r, ok: r.status >= 200 && r.status < 300 }))
					.catch((e) => {
						if (!(e instanceof NotStarted)) throw e;
						return this.fetchTextWithTimeout(url, { method: "POST", headers, body }, deadline, this.timeoutMs, method, signal, maxBodyBytes);
					});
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
		if (resp.credential && (resp.dataPlaneEndpoint ?? resp.data_plane_endpoint)) warm(this.storeCredential(id, resp).endpoint);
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
		const content: unknown = resp.content ?? resp.data ?? resp.file?.content;
		return typeof content === "string" ? Buffer.from(content, "base64") : Buffer.alloc(0);
	}

	async readTextFile(sessionId: string, path: string): Promise<string> {
		return (await this.readFileBytes(sessionId, path)).toString("utf8");
	}

	async writeTextFile(sessionId: string, path: string, text: string, signal?: AbortSignal): Promise<Record<string, any>> {
		const content = Buffer.from(text, "utf8").toString("base64");
		return this.data(sessionId, "WriteFile", { path, content }, signal);
	}

	execCaptured(sessionId: string, command: string, opts?: ExecOptions, signal?: AbortSignal): Promise<ExecResult> {
		return execCaptured(this, sessionId, command, opts, signal);
	}

	runCode(language: Language, code: string, opts?: { env?: Record<string, string>; timeoutSeconds?: number; maxOutputBytes?: number }, signal?: AbortSignal): Promise<ExecResult> {
		return runCode(this, language, code, opts, signal);
	}
}
