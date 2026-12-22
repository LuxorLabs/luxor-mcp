import { readEnv } from "./env.js";

const LEGACY_PREFIX = "tenki_";
const LUXOR_PREFIX = "luxor_";

/** `LUXOR_MCP_TOOL_PREFIX=luxor` advertises every tool as `luxor_*`; unset or any other value keeps `tenki_*`. */
export const TOOL_PREFIX: "tenki" | "luxor" = (readEnv("MCP_TOOL_PREFIX") ?? "").trim().toLowerCase() === "luxor" ? "luxor" : "tenki";

/** The advertised name for a tool defined under its canonical `tenki_*` name. */
export function toolName(name: string): string {
	return TOOL_PREFIX === "luxor" && name.startsWith(LEGACY_PREFIX) ? `${LUXOR_PREFIX}${name.slice(LEGACY_PREFIX.length)}` : name;
}

/** Both prefixes name the same tool, so a config or prompt written for one works with the other. */
export function canonicalName(name: string): string {
	return name.startsWith(LUXOR_PREFIX) ? `${LEGACY_PREFIX}${name.slice(LUXOR_PREFIX.length)}` : name;
}

/** Rewrite the tool names mentioned in text to their advertised names. */
export function withToolNames(text: string, known: ReadonlyMap<string, unknown>): string {
	return TOOL_PREFIX === "luxor" ? text.replace(/\btenki_[a-z_]*[a-z]\b/g, (m) => (known.has(m) ? toolName(m) : m)) : text;
}
