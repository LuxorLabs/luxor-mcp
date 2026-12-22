/**
 * OFFLINE result-path suite: the shape of a tenki_exec result, tenki_move_path
 * semantics, and paths reaching the API unchanged. What exec does in a shell is
 * covered by exec.test.mjs.
 * Runs the real server in-memory against a stubbed API client — ZERO network.
 *
 *   npm run build && node test/exec-output.test.mjs
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isDeepStrictEqual } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DIST = join(dirname(dirname(fileURLToPath(import.meta.url))), "dist");
const { createServer } = await import(join(DIST, "server.js"));

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
	if (cond) { console.log(`  ✓ ${name}`); pass++; }
	else { console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`); fail++; }
};

/** Connect an in-memory client to a server built around a stubbed API client. */
async function connect(stub) {
	const server = createServer(stub);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "exec-output-test", version: "1.0.0" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return client;
}

const baseResult = {
	stdout: "plain\n",
	stderr: "",
	exitCode: 0,
	ok: true,
};

// 1) result contract: structuredContent, and the same JSON as text for clients that read only that
{
	const client = await connect({ execCaptured: async () => ({ ...baseResult }) });
	const res = await client.callTool({ name: "tenki_exec", arguments: { session_id: "s1", command: "echo", args: ["hi"] } });
	check("exec call succeeds", res.isError !== true, JSON.stringify(res.content).slice(0, 120));
	check("structuredContent carries the typed result", res.structuredContent?.ok === true && res.structuredContent?.stdout === "plain\n");
	check("one text block", res.content?.length === 1);
	check("the text block is the same JSON", isDeepStrictEqual(JSON.parse(res.content[0].text), res.structuredContent));
	await client.close();
}

// 2) tenki_move_path: ok keys off the exit code, capture trouble is surfaced separately
{
	const client = await connect({
		execCaptured: async () => ({ ...baseResult, stdout: "", exitCode: 0, ok: false, captureError: "ReadFile blip" }),
	});
	const res = await client.callTool({ name: "tenki_move_path", arguments: { session_id: "s1", from: "/home/tenki/a", to: "/home/tenki/b" } });
	const j = JSON.parse(res.content?.find((c) => c.type === "text")?.text ?? "{}");
	check("move with exit 0 + capture failure → ok:true", j.ok === true, JSON.stringify(j));
	check("move surfaces captureError", j.captureError === "ReadFile blip");
	await client.close();
}
{
	const client = await connect({
		execCaptured: async () => ({ ...baseResult, exitCode: 1, ok: false, stderr: "mv: cannot stat" }),
	});
	const res = await client.callTool({ name: "tenki_move_path", arguments: { session_id: "s1", from: "/home/tenki/a", to: "/home/tenki/b" } });
	const j = JSON.parse(res.content?.find((c) => c.type === "text")?.text ?? "{}");
	check("move with exit 1 → ok:false + stderr", j.ok === false && j.stderr === "mv: cannot stat", JSON.stringify(j));
	await client.close();
}

// 3) path arguments reach the API VERBATIM — validation must reject blanks
// without transforming the value. Regression guard: pathSchema briefly used
// zod's .trim(), which silently retargeted a path carrying leading/trailing
// whitespace (legal in POSIX filenames) to a different file.
{
	const spacey = "/home/tenki/report ";
	const seen = {};
	const client = await connect({
		readFileBytes: async (_sid, path) => { seen.read = path; return Buffer.from("x"); },
		data: async (_sid, method, req) => { seen[method] = req.path; return {}; },
		execCaptured: async (_sid, _cmd, opts) => { seen.mvArgs = opts.args; return { ...baseResult, stdout: "" }; },
	});
	const read = await client.callTool({ name: "tenki_read_file", arguments: { session_id: "s1", path: spacey } });
	check("read_file passes a spacey path verbatim", read.isError !== true && seen.read === spacey, JSON.stringify(seen.read));
	await client.callTool({ name: "tenki_stat_path", arguments: { session_id: "s1", path: spacey } });
	check("stat_path passes a spacey path verbatim", seen.Stat === spacey, JSON.stringify(seen.Stat));
	const mv = await client.callTool({ name: "tenki_move_path", arguments: { session_id: "s1", from: spacey, to: "/home/tenki/b" } });
	check("move_path passes a spacey source verbatim", mv.isError !== true && Array.isArray(seen.mvArgs) && seen.mvArgs.includes(spacey), JSON.stringify(seen.mvArgs));
	check("move_path guards operands with -- (leading-hyphen paths aren't mv options)", seen.mvArgs?.[0] === "--", JSON.stringify(seen.mvArgs));
	let blankRejected = false;
	try {
		const b = await client.callTool({ name: "tenki_read_file", arguments: { session_id: "s1", path: "   " } });
		blankRejected = b.isError === true;
	} catch {
		blankRejected = true;
	}
	check("whitespace-only path still rejected pre-network", blankRejected);
	await client.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
