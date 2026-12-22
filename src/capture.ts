/**
 * Running a command and getting its output back in one piece.
 *
 * A wrapper script redirects the command's streams to files and packs the exit
 * code, sizes and (capped) output into one result, so output size costs nothing
 * and a background child holding a stream does not hold the call. The result
 * goes to the wrapper's stdout, or to a file where only an exit code comes back.
 *
 * The command reaches the wrapper as data in an environment variable: never
 * spliced into the script, and absent from the wrapper's own argv, where
 * `pkill -f name` would find it and kill the wrapper.
 */
import { completeEnd } from "./text.js";

/** Inline-output budget per stream. Two thirds of common client limits (25k tokens) even for digit-heavy output. */
export const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
export const MIN_OUTPUT_BYTES = 1_024;
/** More never fits a model's context, and the full stream stays in the sandbox. */
export const MAX_OUTPUT_BYTES = 1_048_576;
// The start of a log names the command and its context, the end carries the error.
const HEAD_FRACTION = 0.75;
const MAGIC = "luxor-exec-1";

export interface ExecResult {
	exitCode: number;
	/** True only when the command exited 0 and its output was read back. */
	ok: boolean;
	stdout: string;
	stderr: string;
	timedOut?: true;
	/** The command ran but its output could not be read: stdout/stderr are unknown, not empty. */
	captureError?: string;
	stdoutTruncated?: true;
	stderrTruncated?: true;
	/** Sandbox path of the full stream, present only when it was truncated. */
	stdoutPath?: string;
	stderrPath?: string;
}

const ARGV_VAR = "_LUXOR_EXEC_ARGV";
const FILE_VAR = "_LUXOR_EXEC_FILE";
/** Linux takes at most 128 KiB per environment string. */
const MAX_INLINE_FILE_BYTES = 100_000;
/** The file API's root; the platform creates it on images that lack it. If it is gone, only Run can still return the output. */
const FILE_API_HOME = "/home/tenki";

/**
 * Becomes the command. $1 = file to write first, $2 = cwd, $3 = 1 when the
 * command came without arguments, so unless it names an executable it is a
 * shell command line.
 */
const RUN_SCRIPT = `eval "set -- $${ARGV_VAR}"; unset ${ARGV_VAR}
if [ -n "$1" ]; then printf %s "$${FILE_VAR}" >"$1" || exit; unset ${FILE_VAR}; fi
shift
if [ -n "$1" ]; then cd -- "$1" || exit; fi
if [ "$2" = 1 ] && ! command -v "$3" >/dev/null 2>&1; then if command -v bash >/dev/null 2>&1; then exec bash -c "$3"; else exec sh -c "$3"; fi; fi
shift 2
case $(command -v "$1" 2>/dev/null) in */*) exec "$@";; esac
"$@"`;

/**
 * The audit log keeps a command's arguments but not its environment, so the
 * command is passed here as well. Replacing itself keeps it out of the process list.
 */
const LAUNCH_SCRIPT = 'exec sh -c "$1" sh "$2" "$3" "$4" "$5" "$6" "$7"';

/**
 * POSIX sh (dash, bash, busybox). argv: id timeout cap head run-script result ("-" for stdout)
 * - `timeout` kills the command's whole process group (busybox: only the command) and keeps partial output; without that utility the command
 *   replaces this shell, so the API's own deadline kills it and not just a wrapper.
 * - `head -c` instead of cat: a background child may still be writing. BSD head refuses a count of 0.
 * - The stream files go only once the result is wholly written, so a full disk loses nothing.
 */
export const EXEC_SCRIPT = `_lx_d=${FILE_API_HOME}; if [ ! -d "$_lx_d" ] || [ ! -w "$_lx_d" ]; then _lx_d=$PWD; fi
_lx_b=$_lx_d/.mcp-exec-$1 _lx_t=$2 _lx_m=$3 _lx_h=$4 _lx_r=$5 _lx_w=$6
_lx_run() {
if [ "$_lx_t" -gt 0 ]; then timeout -k 2 5 true 2>/dev/null || exec sh -c "$_lx_r"; timeout -k 2 "$_lx_t" sh -c "$_lx_r"; else sh -c "$_lx_r"; fi
}
_lx_s=$(date +%s)
_lx_run </dev/null >"$_lx_b.out" 2>"$_lx_b.err"
_lx_c=$? _lx_x=0
case $_lx_c in 124|137|143) if [ "$_lx_t" -gt 0 ] && [ $(($(date +%s)-_lx_s)) -ge "$_lx_t" ]; then _lx_x=1; fi;; esac
if [ ! -f "$_lx_b.out" ] || [ ! -f "$_lx_b.err" ]; then exit $_lx_c; fi
_lx_o=$(($(wc -c <"$_lx_b.out"))) _lx_e=$(($(wc -c <"$_lx_b.err")))
_lx_put() { if [ "$2" -eq 0 ]; then :; elif [ "$2" -le "$_lx_m" ]; then head -c "$2" "$1"; else head -c "$_lx_h" "$1" && tail -c $((_lx_m-_lx_h)) "$1"; fi; }
_lx_pack() { printf '${MAGIC} %s %s %s %s %s\\n' "$_lx_c" "$_lx_x" "$_lx_o" "$_lx_e" "$_lx_d" && _lx_put "$_lx_b.out" "$_lx_o" && _lx_put "$_lx_b.err" "$_lx_e"; }
if [ "$_lx_w" = - ]; then _lx_pack 2>/dev/null || exit $_lx_c; else _lx_pack >"$_lx_b.res" 2>/dev/null || exit $_lx_c; fi
if [ "$_lx_o" -le "$_lx_m" ]; then rm -f "$_lx_b.out"; fi
if [ "$_lx_e" -le "$_lx_m" ]; then rm -f "$_lx_b.err"; fi
exit $_lx_c`;

export interface ExecOptions {
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	timeoutSeconds?: number;
	maxOutputBytes?: number;
	/** Written before the command starts, relative to the home directory. Must be {@link inlineable}. */
	file?: { name: string; text: string };
}

/** Whether a file can travel with the command instead of in a request of its own. */
export const inlineable = (text: string): boolean => Buffer.byteLength(text) <= MAX_INLINE_FILE_BYTES && !text.includes("\0");

export interface CapturePlan {
	resultPath: string;
	outPath: string;
	errPath: string;
	cap: number;
	argv(result: "file" | "stdout"): string[];
	env: Record<string, string>;
}

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export function planCapture(command: string, opts: ExecOptions): CapturePlan {
	const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const cap = Math.min(MAX_OUTPUT_BYTES, Math.max(MIN_OUTPUT_BYTES, Math.floor(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES)));
	const args = opts.args ?? [];
	const cwd = opts.cwd?.trim() ? opts.cwd : "";
	const base = `${FILE_API_HOME}/.mcp-exec-${id}`;
	return {
		resultPath: `${base}.res`,
		outPath: `${base}.out`,
		errPath: `${base}.err`,
		cap,
		argv: (result) => ["-c", LAUNCH_SCRIPT, "sh", EXEC_SCRIPT, id, String(opts.timeoutSeconds ?? 0), String(cap), String(headBytes(cap)), RUN_SCRIPT, result === "stdout" ? "-" : "file", command, ...args],
		env: {
			...opts.env,
			...(opts.file ? { [FILE_VAR]: Buffer.from(opts.file.text).toString("utf8") } : {}),
			[ARGV_VAR]: [opts.file?.name ?? "", cwd, args.length ? "0" : "1", command, ...args].map(quote).join(" "),
		},
	};
}

const headBytes = (cap: number) => Math.floor(cap * HEAD_FRACTION);

/** One stream as returned: whole, or its head and tail around a marker that says where the rest is. */
export function renderStream(bytes: Buffer, total: number, cap: number, path: string): string {
	if (total <= cap) return bytes.toString("utf8");
	const head = headBytes(cap);
	const start = bytes.subarray(0, completeEnd(bytes.subarray(0, head)));
	const tail = bytes.subarray(head);
	const end = tail.subarray(leadingContinuation(tail));
	return `${start.toString("utf8")}\n[... ${total - start.length - end.length} of ${total} bytes omitted; full output in the sandbox at ${path} ...]\n${end.toString("utf8")}`;
}

/** The tail was cut in the guest, so its first bytes can be the rest of a character whose lead is gone. */
function leadingContinuation(buf: Buffer): number {
	let i = 0;
	while (i < 3 && i < buf.length && (buf[i]! & 0xc0) === 0x80) i++;
	return i;
}

export interface Captured {
	exitCode: number;
	timedOut: boolean;
	stdout: Buffer;
	stderr: Buffer;
	stdoutTotal: number;
	stderrTotal: number;
	home: string;
}

/** Parse a packed result; undefined when it is not a whole one (the wrapper was killed, or the disk filled up). */
export function parseCapture(file: Buffer, cap: number): Captured | undefined {
	const eol = file.indexOf(0x0a);
	const header = eol < 0 ? null : new RegExp(`^${MAGIC} (\\d+) ([01]) (\\d+) (\\d+) (.*)$`).exec(file.subarray(0, eol).toString("utf8"));
	if (!header) return undefined;
	const [code, timedOut, out, err] = header.slice(1, 5).map(Number) as [number, number, number, number];
	const body = file.subarray(eol + 1);
	const outEnd = Math.min(out, cap);
	if (body.length !== outEnd + Math.min(err, cap)) return undefined;
	return {
		exitCode: code,
		timedOut: timedOut === 1,
		stdout: body.subarray(0, outEnd),
		stderr: body.subarray(outEnd, outEnd + Math.min(err, cap)),
		stdoutTotal: out,
		stderrTotal: err,
		home: header[5]!,
	};
}

/** A whole stream file cut to what {@link renderStream} expects. */
export function headAndTail(bytes: Buffer, cap: number): Buffer {
	if (bytes.length <= cap) return bytes;
	const head = headBytes(cap);
	return Buffer.concat([bytes.subarray(0, head), bytes.subarray(bytes.length - (cap - head))]);
}
