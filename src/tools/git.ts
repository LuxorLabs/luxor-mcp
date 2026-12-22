import { z } from "zod";

import type { TenkiClient } from "../client.js";
import { ok } from "../result.js";
import { capText } from "../text.js";
import { defineTool } from "../tool.js";
import { sessionIdSchema } from "./common.js";

/**
 * Git inside a sandbox, one tool per operation. The API exposes a single
 * GitOperation RPC whose `operation` must be clone, checkout, diff or log
 * (GitOperationRequest's buf.validate `in` list) with a string→string args map;
 * these tools give each operation typed arguments and an accurate read/write
 * classification (diff/log are reads, clone/checkout change the filesystem).
 * For any other git command (status, add, commit, push, ...) use tenki_exec.
 *
 * Arg keys are the ones the engine reads :
 * checkout/diff/log run `git -C <directory>` when `directory` is set — without
 * it they run in /home/tenki, which is not a repository unless one was cloned
 * there. Values are argv to the engine's command, never a shell string.
 *
 * The engine places repo, branch, directory, ref, range, base and head in
 * git's argv without `--end-of-options`, so a value starting with `-` would be
 * parsed as an option: `git diff --output=<file>` truncates a file and
 * `git clone --upload-pack=<cmd>` runs a command. Those values are refused
 * here — which is also what keeps tenki_git_diff / tenki_git_log read-only.
 * `path` is safe: the engine always puts it after `--`.
 */

// Inline output budget, matching tenki_exec and tenki_read_file.
const MAX_OUTPUT_BYTES = 32_768;

// The engine re-trims each value with Go's strings.TrimSpace, which also strips
// U+0085 (NEL) — JavaScript's trim() and \s do not — so "\u0085--output=x"
// would reach git as "--output=x". Refuse a '-' behind any such whitespace.
const noOption = (s: string) => !/^[\s\u0085]*-/.test(s);
const NO_OPTION_MSG = "must not start with '-' (git would read it as an option)";

/** A value the engine passes to git as a bare argument. */
const gitArg = (description: string) => z.string().trim().min(1).refine(noOption, NO_OPTION_MSG).describe(description);

const directorySchema = gitArg(
	"Repository directory; default is the home directory itself.",
).optional();

const NARROW: Record<string, string> = {
	diff: "Narrow it with path or range/base/head.",
	log: "Narrow it with max_count, path or range.",
};

async function gitOperation(client: TenkiClient, sessionId: string, operation: string, args: Record<string, string | number | boolean | undefined>) {
	const stringArgs = Object.fromEntries(
		Object.entries(args)
			.filter(([, v]) => v !== undefined)
			.map(([k, v]) => [k, String(v)]),
	);
	const resp = await client.control("GitOperation", { sessionId, operation, args: stringArgs });
	if (typeof resp?.output !== "string") return ok(resp);
	const capped = capText(resp.output, MAX_OUTPUT_BYTES);
	if (!capped.truncated) return ok(resp);
	return ok({
		...resp,
		output: capped.text,
		truncated: true,
		totalBytes: capped.totalBytes,
		note: `Output truncated to ${MAX_OUTPUT_BYTES} bytes. ${NARROW[operation] ?? "Run git through tenki_exec to page the full output."}`,
	});
}

const pathArg = z.string().trim().min(1).optional().describe("Limit to this path, relative to the repository root.");

export const gitTools = [
	defineTool({
		name: "tenki_git_clone",
		title: "Clone Git Repository",
		toolset: "git",
		// git refuses a non-empty target directory.
		kind: "additive",
		description: "Clone a git repository into a new or empty directory of a sandbox.",
		input: {
			session_id: sessionIdSchema,
			repo: gitArg("Repository URL."),
			branch: gitArg("Branch or tag to check out.").optional(),
			depth: z.number().int().positive().optional().describe("Commits of history to fetch."),
			directory: gitArg("Target directory; default is the repository name under home.").optional(),
		},
		run: ({ session_id, ...args }, { client }) => gitOperation(client, session_id, "clone", args),
	}),
	defineTool({
		name: "tenki_git_checkout",
		title: "Check Out Git Ref",
		toolset: "git",
		kind: "destructive",
		description: "Check out a branch, tag or commit in a sandbox repository, or create a branch.",
		input: {
			session_id: sessionIdSchema,
			ref: gitArg("Branch, tag or commit."),
			create: z.boolean().optional().describe("Create ref as a new branch from HEAD."),
			directory: directorySchema,
		},
		run: ({ session_id, ref, create, directory }, { client }) => gitOperation(client, session_id, "checkout", { ref, create: create ? "true" : undefined, directory }),
	}),
	defineTool({
		name: "tenki_git_diff",
		title: "Show Git Diff",
		toolset: "git",
		kind: "read",
		description: "Show a sandbox repository's unstaged changes, or the difference between two refs.",
		input: {
			session_id: sessionIdSchema,
			range: gitArg("Revision range, e.g. main..feature. Not with base or head.").optional(),
			base: gitArg("Ref to diff from.").optional(),
			head: gitArg("Ref to diff to.").optional(),
			path: pathArg,
			directory: directorySchema,
		},
		async run({ session_id, ...args }, { client }) {
			if (args.range !== undefined && (args.base !== undefined || args.head !== undefined)) throw new Error("tenki_git_diff: pass either range or base/head, not both.");
			return gitOperation(client, session_id, "diff", args);
		},
	}),
	defineTool({
		name: "tenki_git_log",
		title: "Show Git Log",
		toolset: "git",
		kind: "read",
		description: "Show a sandbox repository's commit history.",
		input: {
			session_id: sessionIdSchema,
			max_count: z.number().int().positive().max(1000).optional().describe("Most commits to show."),
			range: gitArg("Revision range, e.g. main..feature.").optional(),
			path: pathArg,
			directory: directorySchema,
		},
		run: ({ session_id, ...args }, { client }) => gitOperation(client, session_id, "log", args),
	}),
];
