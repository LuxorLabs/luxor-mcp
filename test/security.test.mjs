/**
 * Offline security-control tests (dummy key, zero network): MCP tool annotations
 * and the least-privilege env controls. Regression guard for SECURITY.md claims.
 *
 *   npm run build && node test/security.test.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist", "index.js");
let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
	if (cond) { console.log(`  ✓ ${name}`); pass++; }
	else { console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); fail++; }
};

/** Spawn the server with extra env and return its advertised tools (offline). */
async function toolsWith(env) {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [SERVER],
		env: { ...process.env, TENKI_API_KEY: "tk_dummy", ...env },
		stderr: "ignore",
	});
	const client = new Client({ name: "sec-test", version: "1.0.0" });
	await client.connect(transport);
	const { tools } = await client.listTools();
	await client.close();
	return tools;
}

try {
	// 1) Default mode: annotations present + correct
	const def = await toolsWith({ LUXOR_MCP_TOOLSETS: "all" });
	const byName = Object.fromEntries(def.map((t) => [t.name, t]));
	check("read tools carry readOnlyHint", byName["luxor_whoami"]?.annotations?.readOnlyHint === true && byName["luxor_get_sandbox"]?.annotations?.readOnlyHint === true);
	check("destructive tools carry destructiveHint", byName["luxor_terminate_sandbox"]?.annotations?.destructiveHint === true && byName["luxor_delete_volume"]?.annotations?.destructiveHint === true && byName["luxor_delete_template_build"]?.annotations?.destructiveHint === true && byName["luxor_delete_egress_policy"]?.annotations?.destructiveHint === true);
	check("egress policy reads are read-only, create/update are not", byName["luxor_get_egress_policy"]?.annotations?.readOnlyHint === true && byName["luxor_list_egress_policies"]?.annotations?.readOnlyHint === true && byName["luxor_create_egress_policy"]?.annotations?.readOnlyHint !== true && byName["luxor_update_egress_policy"]?.annotations?.readOnlyHint !== true);
	check("additive tools are NOT readOnly and NOT destructive", byName["luxor_run_code"]?.annotations?.readOnlyHint === false && byName["luxor_create_sandbox"]?.annotations?.readOnlyHint === false && byName["luxor_create_sandbox"]?.annotations?.destructiveHint === false);
	check("overwrite/modify tools carry destructiveHint (exec, write_file, update_*, git checkout)", ["luxor_exec", "luxor_write_file", "luxor_update_sandbox", "luxor_update_egress_policy", "luxor_git_checkout"].every((n) => byName[n]?.annotations?.destructiveHint === true));
	check("fork_sandbox spends (not read-only, not destructive); list_ci_runner_sizes is read-only", byName["luxor_fork_sandbox"]?.annotations?.readOnlyHint !== true && byName["luxor_fork_sandbox"]?.annotations?.destructiveHint !== true && byName["luxor_list_ci_runner_sizes"]?.annotations?.readOnlyHint === true);
	check("every tool declares openWorldHint (hits external API)", def.every((t) => t.annotations?.openWorldHint === true));
	// Boundary cases the name-prefix heuristic must get right (not tautological):
	check("read_file IS read-only", byName["luxor_read_file"]?.annotations?.readOnlyHint === true);
	check("git diff/log ARE read-only although their names lack a read prefix", byName["luxor_git_diff"]?.annotations?.readOnlyHint === true && byName["luxor_git_log"]?.annotations?.readOnlyHint === true);

	// 2) TENKI_MCP_READONLY: only read tools survive
	const ro = await toolsWith({ LUXOR_MCP_TOOLSETS: "all", TENKI_MCP_READONLY: "1" });
	check("read-only mode registers fewer tools", ro.length > 0 && ro.length < def.length, `${ro.length}`);
	check("read-only mode exposes ZERO destructive tools", ro.every((t) => t.annotations?.destructiveHint !== true));
	check("read-only mode exposes ONLY read-only tools", ro.every((t) => t.annotations?.readOnlyHint === true));
	check("read-only mode drops run_code / create / fork / delete", !ro.some((t) => ["luxor_run_code", "luxor_create_sandbox", "luxor_fork_sandbox", "luxor_delete_volume"].includes(t.name)));
	check("read-only mode KEEPS read_file (pure read)", ro.some((t) => t.name === "luxor_read_file"));
	check("read-only mode keeps git diff/log and drops git clone/checkout", ["luxor_git_diff", "luxor_git_log"].every((n) => ro.some((t) => t.name === n)) && !ro.some((t) => ["luxor_git_clone", "luxor_git_checkout"].includes(t.name)));

	// 3) TENKI_MCP_DISABLED_TOOLS: named denylist.
	const den = await toolsWith({ LUXOR_MCP_TOOLSETS: "all", TENKI_MCP_DISABLED_TOOLS: "luxor_run_code,luxor_terminate_sandbox,luxor_exec" });
	check("denylist removes exactly the named tools", den.length === def.length - 3 && !den.some((t) => ["luxor_run_code", "luxor_terminate_sandbox", "luxor_exec"].includes(t.name)), `${den.length}`);

	// 4) LUXOR_MCP_TOOL_PREFIX=tenki: same tools and hints, advertised under their old tenki_* names
	const old = await toolsWith({ LUXOR_MCP_TOOLSETS: "all", LUXOR_MCP_TOOL_PREFIX: "tenki" });
	check("tenki prefix renames every tool to tenki_*", old.every((t) => t.name.startsWith("tenki_")) && old.map((t) => t.name.replace(/^tenki_/, "luxor_")).sort().join() === def.map((t) => t.name).sort().join(), `${old.length}`);
	check("tenki prefix keeps titles and annotations", old.every((t) => JSON.stringify(t.annotations) === JSON.stringify(byName[t.name.replace(/^tenki_/, "luxor_")]?.annotations)));
	const mixed = JSON.stringify(old).match(/\bluxor_[a-z][a-z_]*/g);
	check("tenki prefix leaves no luxor_* tool name in descriptions or schemas", !mixed, `${mixed}`);
	const leftover = JSON.stringify(def).match(/\btenki_(?!session\b)[a-z][a-z_]*/g);
	check("the default names leave no tenki_* tool name in descriptions or schemas", !leftover, `${leftover}`);
	for (const prefix of ["tenki", "luxor"]) {
		const dis = await toolsWith({ LUXOR_MCP_TOOLSETS: "all", LUXOR_MCP_TOOL_PREFIX: prefix, LUXOR_MCP_DISABLED_TOOLS: "luxor_exec,tenki_run_code" });
		check(`denylist accepts luxor_* and tenki_* names under the ${prefix} prefix`, !dis.some((t) => /_(exec|run_code)$/.test(t.name)) && dis.length === def.length - 2, `${dis.length}`);
	}
	const bogus = await toolsWith({ LUXOR_MCP_TOOLSETS: "all", LUXOR_MCP_TOOL_PREFIX: "acme" });
	check("an unknown prefix means luxor_*", bogus.every((t) => t.name.startsWith("luxor_")) && bogus.length === def.length);
} catch (e) {
	console.error("  ✗ " + (e?.message ?? e));
	fail++;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
