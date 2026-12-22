/**
 * What one caller may see and call, derived from the catalog and the caller's
 * config. This is the only place that applies toolsets, read-only mode and the
 * denylist, so no tool has to remember to.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { TOOLS } from "./catalog.js";
import { readEnv } from "./env.js";
import { REMOVED_TOOLS } from "./removed.js";
import { TOOLSET_NAMES, type ArgGate, type ToolDef, type Toolset } from "./tool.js";
import { canonicalName, toolName, withToolNames } from "./toolNames.js";

export interface ExposureConfig {
	/** undefined: list `core` but keep every older tool and argument callable. */
	toolsets?: Toolset[];
	readOnly: boolean;
	disabled: ReadonlySet<string>;
	/** Without a credential only the credential check can work. */
	credentialed: boolean;
}

export interface ExposedTool {
	def: ToolDef;
	input: z.ZodObject;
	/** Arguments left out for this caller, with the reason to report when one is used. */
	unavailable: ReadonlyMap<string, string>;
}

export interface Exposure {
	config: ExposureConfig;
	toolsets: readonly Toolset[];
	/** The tools/list payload, computed once. */
	listed: readonly Tool[];
	/** The tool, or the reason this caller cannot use it. */
	resolve(name: string): ExposedTool | string;
	isListed(canonical: string): boolean;
}

const BY_NAME: ReadonlyMap<string, ToolDef> = new Map(TOOLS.map((t) => [t.name, t]));
export const renameTools = (text: string): string => withToolNames(text, BY_NAME);

const ENABLE_HINT = "Add it with ?toolsets= on the server URL or LUXOR_MCP_TOOLSETS";

export class ConfigError extends Error {}

/** Parse a comma-separated toolset list; throws ConfigError on an unknown name so a typo cannot change what is exposed. */
export function parseToolsets(raw: string): Toolset[] {
	const names = raw
		.split(",")
		.map((s) => s.trim().toLowerCase())
		.filter(Boolean);
	const unknown = names.filter((n) => n !== "all" && !(TOOLSET_NAMES as string[]).includes(n));
	if (unknown.length || !names.length) {
		throw new ConfigError(`${unknown.length ? `unknown toolset ${unknown.map((n) => JSON.stringify(n)).join(", ")}` : "empty toolset list"}; valid: ${TOOLSET_NAMES.join(", ")}, all`);
	}
	return names.includes("all") ? [...TOOLSET_NAMES] : TOOLSET_NAMES.filter((t) => names.includes(t));
}

/** `undefined` when the value is not a recognisable boolean. */
export function parseFlag(raw: string): boolean | undefined {
	const v = raw.trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(v)) return true;
	if (["", "0", "false", "no", "off"].includes(v)) return false;
	return undefined;
}

let warned = "";
/** Exposure settings from the environment. Anything unclear is read as the stricter option. */
export function exposureFromEnv(credentialed: boolean): ExposureConfig {
	const rawReadOnly = readEnv("MCP_READONLY") ?? "";
	const readOnly = parseFlag(rawReadOnly);
	const disabled = new Set((readEnv("MCP_DISABLED_TOOLS") ?? "").split(/[\s,;]+/).map(canonicalName).filter(Boolean));
	const rawToolsets = readEnv("MCP_TOOLSETS");
	const rawAudit = readEnv("MCP_AUDIT") ?? "";
	const unknown = [...disabled].filter((n) => !BY_NAME.has(n) && !REMOVED_TOOLS.has(n));
	const warnings = [
		...(readOnly === undefined ? [`MCP_READONLY=${JSON.stringify(rawReadOnly)} is not a boolean, so read-only mode is on`] : []),
		...(parseFlag(rawAudit) === undefined ? [`MCP_AUDIT=${JSON.stringify(rawAudit)} is not a boolean, so tool calls are logged`] : []),
		...(unknown.length ? [`MCP_DISABLED_TOOLS names no such tool: ${unknown.join(", ")}`] : []),
	].join("; ");
	if (warnings && warnings !== warned) console.error(`luxor-mcp: ${warnings}`);
	warned = warnings;
	return { ...(rawToolsets ? { toolsets: parseToolsets(rawToolsets) } : {}), readOnly: readOnly ?? true, disabled, credentialed };
}

/** Narrow a config by a request's own settings. A request can never widen what the operator configured. */
export function narrow(base: ExposureConfig, request: { toolsets?: Toolset[]; readOnly?: boolean }): ExposureConfig {
	const toolsets = request.toolsets && base.toolsets ? request.toolsets.filter((t) => base.toolsets!.includes(t)) : (request.toolsets ?? base.toolsets);
	return { ...base, readOnly: base.readOnly || request.readOnly === true, ...(toolsets ? { toolsets } : {}) };
}

const cache = new Map<string, Exposure>();

/** Exposure for a config. Cached: there are few distinct configs, and the HTTP transport asks once per request. */
export function exposureFor(config: ExposureConfig): Exposure {
	const key = JSON.stringify([config.toolsets ?? null, config.readOnly, [...config.disabled].sort(), config.credentialed]);
	let exposure = cache.get(key);
	if (!exposure) {
		exposure = build(config);
		if (cache.size >= 256) cache.delete(cache.keys().next().value!);
		cache.set(key, exposure);
	}
	return exposure;
}

function build(config: ExposureConfig): Exposure {
	const toolsets: readonly Toolset[] = config.toolsets ?? ["core"];
	// `all` keeps what older versions accepted; a chosen subset is exactly that subset.
	const strict = config.toolsets !== undefined && config.toolsets.length < TOOLSET_NAMES.length;
	const enabled = (t: Toolset) => toolsets.includes(t);

	/** Why the tool cannot be called at all, or undefined when it can. */
	const blocked = (def: ToolDef): string | undefined => {
		if (config.disabled.has(def.name) || (def.supersededBy && config.disabled.has(def.supersededBy))) return `${def.name} is disabled on this server.`;
		if (config.readOnly && def.kind !== "read") return `${def.name} changes state and this connection is read-only.`;
		if (!config.credentialed && def.name !== "tenki_auth_status") return `No credential is configured, so only tenki_auth_status works. Set LUXOR_API_KEY and restart the server.`;
		if (!strict || def.name === "tenki_auth_status") return undefined;
		if (def.toolset === "legacy") return `${def.name} is superseded and not available when toolsets are chosen explicitly.`;
		return enabled(def.toolset) ? undefined : `${def.name} is in the "${def.toolset}" toolset, which is not enabled. ${ENABLE_HINT}.`;
	};

	/** Why an argument is refused, or undefined when it is accepted. */
	const refusedArg = (gate: ArgGate | undefined): string | undefined => {
		if (!gate) return undefined;
		for (const name of [gate.replaces ?? []].flat()) {
			const other = BY_NAME.get(name);
			if (config.disabled.has(name) || (config.readOnly && other && other.kind !== "read")) return `disabled on this server together with ${name}`;
		}
		if (!strict) return undefined;
		if (gate.unlisted) return "not accepted when toolsets are chosen explicitly";
		return gate.toolset && !enabled(gate.toolset) ? `needs the "${gate.toolset}" toolset. ${ENABLE_HINT}` : undefined;
	};
	const advertisedArg = (gate: ArgGate | undefined): boolean => !refusedArg(gate) && !gate?.unlisted && (!gate?.toolset || enabled(gate.toolset));

	const tools = new Map<string, ExposedTool>();
	const listed: Tool[] = [];
	for (const def of TOOLS) {
		if (blocked(def)) continue;
		const accepted: Record<string, z.core.$ZodType> = {};
		const advertised: Record<string, z.core.$ZodType> = {};
		const unavailable = new Map<string, string>();
		for (const [key, schema] of Object.entries(def.input)) {
			const gate = (def.gates as Record<string, ArgGate> | undefined)?.[key];
			const refused = refusedArg(gate);
			if (refused) unavailable.set(key, refused);
			else accepted[key] = strict && gate?.advertise ? gate.advertise : schema;
			if (advertisedArg(gate)) advertised[key] = gate?.advertise ?? schema;
		}
		tools.set(def.name, { def, input: z.strictObject(accepted as z.ZodRawShape), unavailable });
		const isListed = def.name === "tenki_auth_status" ? !config.credentialed : def.toolset !== "legacy" && enabled(def.toolset);
		if (isListed) listed.push(toTool(def, z.strictObject(advertised as z.ZodRawShape)));
	}
	const names = new Set(listed.map((t) => canonicalName(t.name)));

	return {
		config,
		toolsets,
		listed,
		isListed: (canonical) => names.has(canonical),
		resolve(name) {
			const canonical = canonicalName(name);
			const tool = tools.get(canonical);
			if (tool) return tool;
			const removed = REMOVED_TOOLS.get(canonical);
			if (removed) return `${canonical} no longer exists. Use ${removed.tool} ${removed.how}.`;
			const def = BY_NAME.get(canonical);
			return def ? blocked(def)! : `Unknown tool ${JSON.stringify(name.slice(0, 80))}. Available: ${[...names].join(", ")}.`;
		},
	};
}

/** Drop JSON Schema keywords that only restate a default. */
function tidySchema(node: unknown): unknown {
	if (Array.isArray(node)) return node.map(tidySchema);
	if (!node || typeof node !== "object") return node;
	const o = node as Record<string, unknown>;
	return Object.fromEntries(
		Object.entries(o)
			.filter(
				([k, v]) =>
					k !== "$schema" &&
					!((k === "maximum" || k === "minimum") && Math.abs(v as number) === Number.MAX_SAFE_INTEGER) &&
					!(k === "propertyNames" && JSON.stringify(v) === '{"type":"string"}'),
			)
			.map(([k, v]) => [k, tidySchema(v)]),
	);
}

function toTool(def: ToolDef, input: z.ZodObject): Tool {
	const inputSchema = tidySchema(z.toJSONSchema(input, { io: "input" })) as Tool["inputSchema"];
	const tool: Tool = {
		name: toolName(def.name),
		title: def.title,
		description: def.description,
		inputSchema,
		annotations: {
			title: def.title,
			readOnlyHint: def.kind === "read",
			destructiveHint: def.kind === "destructive",
			idempotentHint: def.kind === "read",
			openWorldHint: true,
		},
	};
	return JSON.parse(renameTools(JSON.stringify(tool))) as Tool;
}
