import { z } from "zod";

import type { TenkiClient } from "../client.js";
import { compact, ok } from "../result.js";
import { utf8CharEnd, utf8CharStart } from "../text.js";
import { defineTool } from "../tool.js";
import { pathSchema, sessionIdSchema } from "./common.js";

const DEFAULT_READ_BYTES = 32_768;
const MAX_READ_BYTES = 1_048_576;
/** Text files do not contain NUL; git uses the same test on the same prefix. */
const BINARY_PROBE_BYTES = 8_000;

async function listDirectory(client: TenkiClient, sessionId: string, path: string, includeHidden: boolean, signal?: AbortSignal) {
	const resp = await client.data(sessionId, "List", { path, includeHidden }, signal);
	const entries = Array.isArray(resp.entries) ? (resp.entries as Record<string, any>[]) : [];
	return {
		path,
		entries: entries
			.filter((e) => !/^\.mcp-exec-.*\.res$/.test(String(e.name)))
			.map((e) => {
				const modifiedMs = Number(e.modifiedUnixNs ?? 0) / 1e6;
				return compact({
					name: e.name,
					isDir: e.isDir || undefined,
					size: e.isDir ? undefined : Number(e.size ?? 0),
					modified: modifiedMs ? `${new Date(modifiedMs).toISOString().slice(0, 19)}Z` : undefined,
				});
			}),
	};
}

export const fileTools = [
	defineTool({
		name: "tenki_read_file",
		title: "Read File",
		toolset: "core",
		kind: "read",
		description: "Read a text file from a sandbox's home directory, up to max_bytes from offset. When truncated is true, pass nextOffset as offset for the next part.",
		input: {
			session_id: sessionIdSchema,
			path: pathSchema,
			offset: z.number().int().min(0).optional().describe("Byte to start at (default 0)."),
			max_bytes: z.number().int().min(1024).max(MAX_READ_BYTES).optional().describe(`Default ${DEFAULT_READ_BYTES}.`),
		},
		async run({ session_id, path, offset, max_bytes }, { client, signal }) {
			const buf = await client.readFileBytes(session_id, path, { signal });
			const totalBytes = buf.length;
			const requested = offset ?? 0;
			if (requested > totalBytes) throw new Error(`offset ${requested} is past the end of ${path} (${totalBytes} bytes).`);
			if (buf.subarray(0, BINARY_PROBE_BYTES).includes(0)) return ok({ path, totalBytes, binary: true, note: "Not text, so the content was left out." });
			const start = utf8CharStart(buf, requested);
			const end = utf8CharEnd(buf, start, start + (max_bytes ?? DEFAULT_READ_BYTES));
			const truncated = end < totalBytes;
			return ok({
				path,
				content: buf.subarray(start, end).toString("utf8"),
				totalBytes,
				...(start > 0 || truncated ? { offset: start, bytesReturned: end - start } : {}),
				...(truncated ? { truncated: true, nextOffset: end } : {}),
			});
		},
	}),
	defineTool({
		name: "tenki_write_file",
		title: "Write File",
		toolset: "core",
		kind: "destructive",
		description: "Create a text file in a sandbox's home directory, or replace its entire contents.",
		input: { session_id: sessionIdSchema, path: pathSchema, content: z.string().describe("Text to write.") },
		run: async (a, { client }) => ok(await client.writeTextFile(a.session_id, a.path, a.content)),
	}),
	defineTool({
		name: "tenki_list_files",
		title: "List Directory",
		toolset: "core",
		kind: "read",
		description: "List one directory under a sandbox's home, including dotfiles.",
		input: {
			session_id: sessionIdSchema,
			path: pathSchema.optional().describe("Directory (default: home)."),
			include_hidden: z.boolean().optional().describe("Default true."),
		},
		// The data plane hides dotfiles unless asked, which makes an agent conclude .git or .env is missing.
		run: async (a, { client, signal }) => ok(await listDirectory(client, a.session_id, a.path ?? ".", a.include_hidden !== false, signal)),
	}),
	defineTool({
		name: "tenki_get_upload_url",
		title: "Get File Upload URL",
		toolset: "core",
		// The returned URL accepts a PUT that can replace a file.
		kind: "destructive",
		description: "Get a short-lived signed URL that accepts an HTTP PUT into a sandbox path. For binary files or ones too large for tenki_write_file.",
		input: { session_id: sessionIdSchema, path: pathSchema, content_type: z.string().optional().describe("MIME type of the upload.") },
		run: async (a, { client }) => ok(await client.control("GetArtifactUploadUrl", compact({ sessionId: a.session_id, path: a.path, contentType: a.content_type || undefined }))),
	}),
	defineTool({
		name: "tenki_get_download_url",
		title: "Get Artifact Download URL",
		toolset: "files",
		kind: "read",
		description: "Get a short-lived signed URL to download an artifact by id, e.g. a template build log. Sandbox files have no artifact id.",
		input: { artifact_id: z.string().describe("Artifact id, e.g. from a template build."), session_id: sessionIdSchema.optional() },
		gates: { session_id: { unlisted: true } },
		run: async (a, { client }) => ok(await client.control("GetArtifactDownloadUrl", { artifactId: a.artifact_id })),
	}),
	defineTool({
		name: "tenki_stat_path",
		title: "Get Path Info",
		toolset: "files",
		kind: "read",
		description: "Get the size, mode and modification time of one file or directory in a sandbox.",
		input: { session_id: sessionIdSchema, path: pathSchema },
		run: async (a, { client, signal }) => ok(await client.data(a.session_id, "Stat", { path: a.path }, signal)),
	}),
	defineTool({
		name: "tenki_make_dir",
		title: "Create Directory",
		toolset: "files",
		kind: "additive",
		description: "Create a directory in a sandbox.",
		input: {
			session_id: sessionIdSchema,
			path: pathSchema,
			recursive: z.boolean().optional().describe("Also create missing parents (default false)."),
			mode: z.number().int().min(0).max(0o7777).optional().describe("Permission bits as a decimal number, e.g. 448 for 0700."),
		},
		run: async (a, { client }) => ok(await client.data(a.session_id, "Mkdir", compact({ path: a.path, recursive: a.recursive || undefined, mode: a.mode }))),
	}),
	defineTool({
		name: "tenki_remove_path",
		title: "Delete File or Directory",
		toolset: "files",
		kind: "destructive",
		description: "Delete a file or directory in a sandbox.",
		input: { session_id: sessionIdSchema, path: pathSchema, recursive: z.boolean().optional().describe("Needed for a non-empty directory (default false).") },
		run: async (a, { client }) => ok(await client.data(a.session_id, "Remove", compact({ path: a.path, recursive: a.recursive || undefined }))),
	}),
	defineTool({
		name: "tenki_move_path",
		title: "Move or Rename Path",
		toolset: "files",
		kind: "destructive",
		description: "Move or rename a file or directory within a sandbox. An existing file at the destination is replaced.",
		input: { session_id: sessionIdSchema, from: pathSchema, to: pathSchema },
		async run({ session_id, from, to }, { client, signal }) {
			// The data plane has no Move. `--` keeps a leading-hyphen path from being read as an option. `ok` follows the
			// exit code alone: failing to read mv's output says nothing about whether the file moved.
			const r = await client.execCaptured(session_id, "mv", { args: ["--", from, to] }, signal);
			return ok({ from, to, ok: r.exitCode === 0, exitCode: r.exitCode, ...(r.stderr ? { stderr: r.stderr } : {}), ...(r.captureError ? { captureError: r.captureError } : {}) });
		},
	}),
];
