import { z } from "zod";

import { okStructured } from "../result.js";
import { defineTool } from "../tool.js";
import { envSchema, sessionIdSchema } from "./common.js";

const timeoutSchema = z.number().int().positive().max(86_400).optional().describe("Kill it after this many seconds, keeping partial output.");
const maxOutputSchema = z.number().int().min(1024).max(10_000_000).optional().describe("Cap per stream (default 32768, at most 1048576).");

export const execTools = [
	defineTool({
		name: "tenki_exec",
		title: "Run Command in Sandbox",
		toolset: "core",
		kind: "destructive",
		description: "Run a command in a sandbox and return its exit code and output. Over the cap, the head and tail are returned and the full output stays at stdoutPath/stderrPath. End with & and redirect output for servers and long jobs.",
		input: {
			session_id: sessionIdSchema,
			command: z.string().min(1).describe("Shell command line, or an executable when args is given."),
			args: z.array(z.string()).optional().describe("Arguments passed as is, without a shell."),
			cwd: z.string().optional().describe("Default: /home/tenki, or a container image's working directory."),
			env: envSchema,
			timeout_seconds: timeoutSchema,
			max_output_bytes: maxOutputSchema,
		},
		run: async (a, { client, signal }) =>
			okStructured({
				...(await client.execCaptured(a.session_id, a.command, { args: a.args, cwd: a.cwd, env: a.env, timeoutSeconds: a.timeout_seconds, maxOutputBytes: a.max_output_bytes }, signal)),
			}),
	}),
	defineTool({
		name: "tenki_run_code",
		title: "Run Code in a Throwaway Sandbox",
		toolset: "core",
		kind: "additive",
		description: "Run one snippet in a new sandbox that is destroyed right after, and return its exit code and output. Use tenki_create_sandbox when files, packages or state must last beyond one call.",
		input: {
			language: z.enum(["shell", "python", "javascript"]).describe("Runs with sh, python3 or node."),
			code: z.string().describe("Source to run."),
			env: envSchema,
			timeout_seconds: timeoutSchema,
			max_output_bytes: maxOutputSchema,
		},
		run: async (a, { client, signal }) =>
			okStructured({ ...(await client.runCode(a.language, a.code, { env: a.env, timeoutSeconds: a.timeout_seconds, maxOutputBytes: a.max_output_bytes }, signal)) }),
	}),
];
