import { readEnv } from "./env.js";

const LEGACY_PREFIX = "tenki_";
const LUXOR_PREFIX = "luxor_";

/** `LUXOR_MCP_TOOL_PREFIX=tenki` advertises every tool under its old `tenki_*` name; unset or any other value means `luxor_*`. */
export const TOOL_PREFIX: "tenki" | "luxor" = (readEnv("MCP_TOOL_PREFIX") ?? "").trim().toLowerCase() === "tenki" ? "tenki" : "luxor";

/** The advertised name for a tool defined under its canonical `luxor_*` name. */
export function toolName(name: string): string {
	return TOOL_PREFIX === "tenki" && name.startsWith(LUXOR_PREFIX) ? `${LEGACY_PREFIX}${name.slice(LUXOR_PREFIX.length)}` : name;
}

/** Both prefixes name the same tool, so a config or prompt written for one works with the other. */
export function canonicalName(name: string): string {
	return name.startsWith(LEGACY_PREFIX) ? `${LUXOR_PREFIX}${name.slice(LEGACY_PREFIX.length)}` : name;
}

/** Rewrite the tool names mentioned in text to their advertised names. */
export function withToolNames(text: string, known: ReadonlyMap<string, unknown>): string {
	return TOOL_PREFIX === "tenki" ? text.replace(/\bluxor_[a-z_]*[a-z]\b/g, (m) => (known.has(m) ? toolName(m) : m)) : text;
}
