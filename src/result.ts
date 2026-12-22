/** Tool results: compact JSON, without fields that only matter inside the platform. */

export interface ToolResult {
	[key: string]: unknown;
	content: { type: "text"; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
}

const PUBLIC_KEYS: Record<string, string> = {
	registryRef: "image",
	registry_ref: "image",
	sourceRegistryImageId: "sourceImageId",
	source_registry_image_id: "source_image_id",
	sourceRegistryWorkspaceId: "sourceImageWorkspaceId",
	source_registry_workspace_id: "source_image_workspace_id",
	sourceRegistryRef: "sourceImage",
	source_registry_ref: "source_image",
	registryImageName: "publishedImageName",
	registry_image_name: "published_image_name",
};

/** Host placement and storage-tier bookkeeping: no tool takes them and a caller cannot act on them. */
const INTERNAL_KEYS = new Set(["hostId", "localReadyHostId", "localReadyAt", "r2UploadedAt", "cephReadyAt", "cpuProfile"]);

/** Keep registry-backed implementation fields out of public MCP responses. */
export function publicValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(publicValue);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.filter(([key, child]) => child !== null && child !== undefined && !INTERNAL_KEYS.has(key))
			.map(([key, child]) => [PUBLIC_KEYS[key] ?? key, publicValue(child)]),
	);
}

/**
 * Sandbox output is untrusted (SECURITY.md). JSON already escapes C0 controls;
 * this also escapes DEL, C1 (U+009B is CSI), bidi overrides and zero-width
 * characters, which could otherwise disguise text in a transcript.
 */
function escapeInvisible(json: string): string {
	return json.replace(/[\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export const toJsonText = (value: unknown): string => escapeInvisible(JSON.stringify(value) ?? "null");

/** Serialize any tool return value as MCP text content. */
export const ok = (value: unknown): ToolResult => ({ content: [{ type: "text", text: toJsonText(publicValue(value)) }] });

/** A typed result for clients that read structuredContent; the text block carries the same JSON. */
export const okStructured = (value: Record<string, unknown>): ToolResult => ({
	content: [{ type: "text", text: toJsonText(value) }],
	structuredContent: value,
});

/** Drop undefined entries. */
export const compact = (o: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** undefined for "", 0-length arrays and empty objects, so {@link compact} leaves them off the wire. */
export function filled<T>(v: T): T | undefined {
	if (v === undefined || v === null || v === "") return undefined;
	if (typeof v === "object" && Object.keys(v as object).length === 0) return undefined;
	return v;
}

type Row = Record<string, unknown>;

/** Second precision is enough to compare ages and costs a third fewer tokens per timestamp. */
const shortTime = (v: unknown): unknown => (typeof v === "string" ? v.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.\d+Z$/, "$1Z") : v);

const pick = (row: Row, keys: readonly string[]): Row =>
	Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, k.endsWith("At") ? shortTime(row[k]) : row[k]]));

const SESSION_ROW = [
	"id",
	"name",
	"state",
	"cpuCores",
	"memoryMb",
	"diskSizeGb",
	"createdAt",
	"timeoutAt",
	"lastActivityAt",
	"sticky",
	"tags",
	"snapshotId",
	"terminalError",
] as const;
const SESSION_ACK = ["id", "name", "state", "timeoutAt", "sticky", "tags", "pauseSnapshotId", "terminalError"] as const;
const SNAPSHOT_ROW = ["id", "name", "state", "type", "sessionId", "createdAt", "expiresAt", "sizeBytes", "compressedBytes", "cpuCores", "memoryMb", "diskSizeGb", "tags"] as const;

const asRow = (v: unknown): Row => (v && typeof v === "object" ? (v as Row) : {});

/** Replace each row of a list response with its short form unless the caller asked for everything. */
function shortRows(resp: Row, key: string, fields: readonly string[], verbose?: boolean): Row {
	const rows = Array.isArray(resp[key]) ? (resp[key] as unknown[]) : [];
	return { ...resp, [key]: verbose ? rows : rows.map((r) => pick(asRow(r), fields)) };
}
export const sessionRows = (resp: Row, verbose?: boolean): Row => shortRows(resp, "sessions", SESSION_ROW, verbose);
export const snapshotRows = (resp: Row, verbose?: boolean): Row => shortRows(resp, "snapshots", SNAPSHOT_ROW, verbose);

/** The caller already knows the sandbox it changed: return its identity and what the call can have altered. */
export function sessionAck(resp: Row): Row {
	const { session, ...rest } = resp;
	return session && typeof session === "object" ? { session: pick(session as Row, SESSION_ACK), ...rest } : resp;
}

/** One sandbox in full, minus the owner (the caller) and platform metadata. */
export function sessionDetail(session: unknown): Row {
	const { ownerType: _t, ownerId: _i, metadata, ...rest } = asRow(session);
	const { enable_opencode: _o, ...userMetadata } = asRow(metadata);
	return { ...Object.fromEntries(Object.entries(rest).map(([k, v]) => [k, k.endsWith("At") ? shortTime(v) : v])), ...(filled(userMetadata) ? { metadata: userMetadata } : {}) };
}
