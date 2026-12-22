/**
 * Commands: in one request over the data plane's `Run` stream, or, when that
 * certainly did not run the command, through ExecuteCommand and a file read.
 */
import { type CapturePlan, type Captured, type ExecOptions, type ExecResult, headAndTail, inlineable, parseCapture, planCapture, renderStream } from "./capture.js";
import type { TenkiClient } from "./client.js";
import { ApiError } from "./errors.js";
import { NotStarted } from "./http2.js";
import { RunError, type RunResult, runStream } from "./runStream.js";

export type Language = "shell" | "python" | "javascript";

/** Our in-guest `timeout` should fire before the API's deadline, which loses partial output. */
const API_TIMEOUT_GRACE_SECONDS = 5;
/** Largest stream pulled whole when a command was killed before it could pack its own output. */
const MAX_FALLBACK_READ_BYTES = 8 * 1024 * 1024;
const MAX_CAPTURE_HEADER_BYTES = 4_096;

const INTERPRETERS: Record<Language, { file: string; command: string }> = {
	shell: { file: "main.sh", command: "sh" },
	python: { file: "main.py", command: "python3" },
	javascript: { file: "main.js", command: "node" },
};

interface Outcome {
	exitCode: number;
	timedOut: boolean;
	captured?: Captured;
	/** Why there is no result to be had, when the platform said so. */
	lost?: string;
	/** Files that are left in the sandbox although nothing refers to them. */
	leftovers: string[];
}

const packedLimit = (plan: CapturePlan) => 2 * plan.cap + MAX_CAPTURE_HEADER_BYTES;
const apiTimeout = (opts: ExecOptions) => (opts.timeoutSeconds ? { timeout: `${opts.timeoutSeconds + API_TIMEOUT_GRACE_SECONDS}s` } : {});

/** Ends after which the command's files can still be read. Anything else says why it could not start or was cut off. */
const NORMAL_ENDS = new Set(["", "exit", "signaled", "timeout", "grace_timeout"]);
/** A certificate the sandbox's host does not accept: expired, or the sandbox moved. */
const STALE_CERTIFICATE = new Set(["unauthenticated", "not_found"]);

/** Undefined when the command certainly did not run this way. */
async function overStream(client: TenkiClient, sessionId: string, plan: CapturePlan, opts: ExecOptions, signal?: AbortSignal): Promise<Outcome | undefined> {
	const timeout = apiTimeout(opts);
	let run: RunResult | undefined;
	for (let fresh = false; !run; fresh = true) {
		// ExecuteCommand explains better why a sandbox has no credential, e.g. that it is paused.
		const cred = await client.credentialFor(sessionId).catch(() => undefined);
		if (!cred?.endpoint) return undefined;
		try {
			run = await runStream({
				endpoint: cred.endpoint,
				certificate: cred.token,
				sessionId,
				cmd: ["sh", ...plan.argv("stdout")],
				env: plan.env,
				...(timeout.timeout ? { timeoutMs: Number.parseInt(timeout.timeout, 10) * 1000 } : {}),
				budgetMs: client.timeoutFor("ExecuteCommand", timeout),
				maxOutputBytes: packedLimit(plan),
				signal,
			});
		} catch (e) {
			if (e instanceof RunError && e.code === "unavailable") await explainUnavailable(client, sessionId, e);
			if (!(e instanceof NotStarted)) throw e;
			if (fresh || !STALE_CERTIFICATE.has(e.code)) return undefined;
			client.forgetCredential(sessionId);
		}
	}
	const captured = parseCapture(run.stdout, plan.cap);
	return { exitCode: run.exitCode, timedOut: run.timedOut, ...(NORMAL_ENDS.has(run.reason) ? {} : { lost: run.reason }), captured, leftovers: captured ? [] : [plan.outPath, plan.errPath] };
}

/** A paused sandbox and a broken one look the same to the data plane. */
async function explainUnavailable(client: TenkiClient, sessionId: string, e: RunError): Promise<void> {
	const { session } = await client.control("GetSession", { sessionId }).catch(() => ({ session: undefined }));
	const state = String(session?.state ?? "").replace("SESSION_STATE_", "");
	if (!state || state === "RUNNING") return;
	e.message = e.started ? `${e.message} The sandbox is now ${state}.` : `The sandbox is ${state}: session is not ready for command execution.`;
}

async function overControlPlane(client: TenkiClient, sessionId: string, plan: CapturePlan, opts: ExecOptions, signal?: AbortSignal): Promise<Outcome> {
	const resp = await client.control("ExecuteCommand", { sessionId, command: "sh", args: plan.argv("file"), env: plan.env, ...apiTimeout(opts) }, undefined, signal);
	const execution = (resp.execution as Record<string, any>) ?? resp;
	// proto3 omits zero values, so an absent code is 0; an unparseable one must not pass for success.
	const code = Number(execution.exitCode ?? 0);
	const outcome: Outcome = {
		exitCode: Number.isFinite(code) ? Math.trunc(code) : -1,
		timedOut: String(execution.status ?? "").includes("TIMED_OUT"),
		leftovers: [plan.resultPath],
	};
	const file = await client.readFileBytes(sessionId, plan.resultPath, { maxBytes: packedLimit(plan), signal }).catch((e: unknown) => {
		if (e instanceof ApiError && (e.code === "not_found" || e.status === 404)) return undefined;
		outcome.lost = (e as Error).message;
		return undefined;
	});
	if (file) outcome.captured = parseCapture(file, plan.cap);
	if (!outcome.captured) outcome.leftovers.push(plan.outPath, plan.errPath);
	return outcome;
}

/** The wrapper was killed before it packed the output: read the stream files it left behind. */
async function readUnpacked(client: TenkiClient, sessionId: string, plan: CapturePlan): Promise<Captured> {
	const read = async (path: string) => {
		const size = Number((await client.data(sessionId, "Stat", { path })).size ?? 0);
		if (size > MAX_FALLBACK_READ_BYTES) throw new Error(`output is ${size} bytes; read it in the sandbox at ${path}`);
		const bytes = await client.readFileBytes(sessionId, path);
		return { bytes: headAndTail(bytes, plan.cap), total: bytes.length };
	};
	const [out, err] = await Promise.all([read(plan.outPath), read(plan.errPath)]);
	return { exitCode: -1, timedOut: false, stdout: out.bytes, stderr: err.bytes, stdoutTotal: out.total, stderrTotal: err.total, home: "" };
}

const removeQuietly = (client: TenkiClient, sessionId: string, paths: string[]) => Promise.allSettled(paths.map((path) => client.data(sessionId, "Remove", { path })));

/**
 * Run a command and return its exit code and output. Truncation does not affect
 * `ok`; failing to read the output does, because empty streams next to exit 0
 * would look like success.
 */
export async function execCaptured(client: TenkiClient, sessionId: string, command: string, opts: ExecOptions = {}, signal?: AbortSignal): Promise<ExecResult> {
	const plan = planCapture(command, opts);
	let outcome: Outcome;
	try {
		outcome = (await overStream(client, sessionId, plan, opts, signal)) ?? (await overControlPlane(client, sessionId, plan, opts, signal));
	} catch (e) {
		// It may have been stopped halfway, before the wrapper could tidy up.
		if (!(e instanceof ApiError) || (e instanceof RunError && e.started)) client.background(removeQuietly(client, sessionId, [plan.resultPath, plan.outPath, plan.errPath]));
		throw e;
	}

	let { captured, leftovers } = outcome;
	let captureError = captured ? undefined : outcome.lost;
	if (!captured && !captureError) {
		try {
			captured = await readUnpacked(client, sessionId, plan);
		} catch (e) {
			captureError = (e as Error).message;
		}
	}
	const out = captured ?? { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), stdoutTotal: 0, stderrTotal: 0, timedOut: false, home: "" };
	const outTruncated = out.stdoutTotal > plan.cap;
	const errTruncated = out.stderrTotal > plan.cap;
	const at = (path: string) => (out.home ? `${out.home}${path.slice(path.lastIndexOf("/"))}` : path);
	leftovers = leftovers.filter((path) => !(outTruncated && path === plan.outPath) && !(errTruncated && path === plan.errPath));
	if (leftovers.length) client.background(removeQuietly(client, sessionId, leftovers));

	return {
		exitCode: outcome.exitCode,
		ok: outcome.exitCode === 0 && !captureError && !outcome.timedOut && !out.timedOut,
		stdout: renderStream(out.stdout, out.stdoutTotal, plan.cap, at(plan.outPath)),
		stderr: renderStream(out.stderr, out.stderrTotal, plan.cap, at(plan.errPath)),
		...(outcome.timedOut || out.timedOut ? { timedOut: true } : {}),
		...(captureError ? { captureError } : {}),
		...(outTruncated ? { stdoutTruncated: true, stdoutPath: at(plan.outPath) } : {}),
		...(errTruncated ? { stderrTruncated: true, stderrPath: at(plan.errPath) } : {}),
	};
}

/**
 * Boot a throwaway sandbox, run code, return its output, terminate it.
 * Small and short-lived by construction, so if the terminate is lost the
 * sandbox is paused within minutes and then deleted.
 */
export async function runCode(
	client: TenkiClient,
	language: Language,
	code: string,
	opts: { env?: Record<string, string>; timeoutSeconds?: number; maxOutputBytes?: number } = {},
	signal?: AbortSignal,
): Promise<ExecResult> {
	// Shutdown waits for this call too, so that it gets to terminate its sandbox.
	let finished = () => {};
	client.background(new Promise<void>((resolve) => (finished = resolve)));
	let sessionId: string | undefined;
	try {
		const owner = await client.resolveOwner();
		const lifetime = Math.max(600, (opts.timeoutSeconds ?? 0) + 120);
		const { session } = await client.createSession(
			{ cpuCores: 1, memoryMb: 1024, maxDuration: `${lifetime}s`, idleTimeoutMinutes: 5, pauseRetention: "60s", waitReady: true, ...owner, ...(opts.env && Object.keys(opts.env).length ? { env: opts.env } : {}) },
			signal,
		);
		sessionId = session.id as string;
		await client.untilRunning(session, signal);
		const { file, command } = INTERPRETERS[language];
		const inline = inlineable(code);
		if (!inline) await client.writeTextFile(sessionId, file, code, signal);
		const { stdoutPath, stderrPath, ...result } = await execCaptured(client, sessionId, command, { args: [file], ...opts, ...(inline ? { file: { name: file, text: code } } : {}) }, signal);
		// The full output dies with the sandbox, so do not point at it.
		const gone = (text: string, path?: string) => (path ? text.replace(`; full output in the sandbox at ${path}`, "") : text);
		return { ...result, stdout: gone(result.stdout, stdoutPath), stderr: gone(result.stderr, stderrPath) };
	} finally {
		if (sessionId) client.background(client.control("TerminateSession", { sessionId }));
		finished();
	}
}
