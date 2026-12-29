/** Tool definition types. Every tool is plain data plus a `run`; what a caller sees is derived in exposure.ts. */
import { z } from "zod";

import type { TenkiClient } from "./client.js";
import type { ToolResult } from "./result.js";

export const TOOLSETS = {
	core: "sandboxes, commands, files, preview URLs, snapshots, usage",
	files: "stat, mkdir, move, delete and artifact downloads",
	git: "typed clone, checkout, diff, log",
	previews: "authenticated previews, binding and tokens",
	snapshots: "rename, tag, expire and download snapshots",
	volumes: "persistent volumes",
	templates: "custom images, builds, setup env and secrets",
	network: "saved egress policies, HTTP rules, Tailscale",
	ssh: "SSH keys, certificates, gateways",
	admin: "CI runner sizes, wildcard preview domains, keep-alive",
} as const;
export type Toolset = keyof typeof TOOLSETS;
export const TOOLSET_NAMES = Object.keys(TOOLSETS) as Toolset[];

/**
 * read: no state change and no spend. additive: only creates or extends.
 * destructive: may overwrite, interrupt or delete. Maps to the MCP annotations.
 */
export type ToolKind = "read" | "additive" | "destructive";

/** Why an argument may be unavailable or left out of the advertised schema. */
export interface ArgGate {
	/** Advertised only with this toolset. */
	toolset?: Toolset;
	/** Never advertised, e.g. it carries a secret or was superseded. */
	unlisted?: true;
	/** The argument does the job of these tools, so disabling one of them disables it. */
	replaces?: string | readonly string[];
	/** Narrower schema to advertise. When toolsets are chosen explicitly it is also the accepted one. */
	advertise?: z.ZodType;
}

export interface ToolContext {
	client: TenkiClient;
	signal: AbortSignal;
}

export interface ToolDef<Shape extends z.ZodRawShape = z.ZodRawShape> {
	/** Canonical `luxor_*` name; the old `tenki_*` spelling is derived from it. */
	name: string;
	title: string;
	/** `legacy` tools are superseded by another tool but still in use: callable by name, never listed. */
	toolset: Toolset | "legacy";
	/** The tool that replaced this legacy one. Disabling it disables this too, since an operator no longer sees this one listed. */
	supersededBy?: string;
	kind: ToolKind;
	description: string;
	input: Shape;
	gates?: { [K in keyof Shape]?: ArgGate };
	run(args: z.infer<z.ZodObject<Shape>>, ctx: ToolContext): Promise<ToolResult>;
}

export function defineTool<Shape extends z.ZodRawShape>(def: ToolDef<Shape>): ToolDef {
	return def as unknown as ToolDef;
}
