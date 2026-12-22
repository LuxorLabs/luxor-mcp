/** Argument schemas and wire helpers shared by the tools. */
import { z } from "zod";

import type { TenkiClient } from "../client.js";

export const envSchema = z.record(z.string(), z.string()).optional().describe("Environment variables.");

/** Trimmed: whitespace around a UUID is always an accident. Paths are not, see {@link pathSchema}. */
export const sessionIdSchema = z.string().trim().min(1).describe("Sandbox id.");

export const portSchema = z.number().int().min(1).max(65535).describe("TCP port inside the sandbox.");

/** Blank paths are refused without trimming the value: outer whitespace is legal in filenames. */
export const pathSchema = z
	.string()
	.refine((s) => s.trim().length > 0, "path must not be empty or whitespace-only")
	.describe("Absolute, or relative to /home/tenki.");

/** Matches the server's validatePreviewSlug; reserved names and doubled hyphens are checked there. */
export const slugSchema = z
	.string()
	.min(3)
	.max(63)
	.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "lowercase letters, digits, and hyphens; cannot start or end with a hyphen");

const TAG = z.string().max(32).regex(/^[a-z0-9][a-z0-9_:.-]*$/, "lowercase letters, digits, and _:.- ; must start with a letter or digit");
export const tagsSchema = z.array(TAG).max(20).optional().describe("Labels to filter by later.");
export const newTagsSchema = tagsSchema.describe("Replacement tags; [] removes all.");
export const clearTagsSchema = z.boolean().optional();
export const tagFilterSchema = z.array(z.string()).optional().describe("Must carry all of these tags.");

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Wire mapping for the tags/clear_tags pair. proto3 drops an empty repeated
 * field, so `[]` becomes clearTags; both together are refused because the
 * server clears first and would silently discard the list.
 */
export function tagsPatch(tags?: string[], clearTags?: boolean): { tags?: string[]; clearTags?: true } {
	if (clearTags && tags && tags.length) {
		throw new Error("pass either tags (a replacement list) or clear_tags, not both — clear_tags would win and the tags would be silently dropped.");
	}
	if (clearTags || (tags !== undefined && tags.length === 0)) return { clearTags: true };
	return tags && tags.length ? { tags } : {};
}

export const searchSchema = z.string().max(256).optional();
export const expiresAtSchema = z.string().optional().describe("RFC 3339 expiry; omit for none.");
export const workspaceIdSchema = z.string().optional().describe("Defaults to the credential's workspace.");
export const verboseSchema = z.boolean().optional().describe("Return every field of each row.");
export const pageArgs = {
	page_size: z.number().int().min(1).max(100).optional().describe("Rows per page."),
	page_token: z.string().optional().describe("nextPageToken of the previous page."),
};
export const page = (a: { page_size?: number; page_token?: string }) => ({ pageSize: a.page_size, pageToken: a.page_token || undefined });

/** Prefix a bare enum name the way protobuf JSON expects it (e.g. RUNNING → SESSION_STATE_RUNNING). */
export const protoEnum = (prefix: string, value: string): string => `${prefix}_${value}`;
export const protoEnums = (prefix: string, values?: readonly string[]) => (values?.length ? values.map((v) => protoEnum(prefix, v)) : undefined);

export const listArgs = {
	sort_desc: z.boolean().optional().describe("Descending order."),
	include_facets: z.boolean().optional().describe("Also count rows per state."),
};
/** Server-side options shared by the sandbox, volume, template and preview-URL lists. */
export const listQuery = (a: { search?: string; include_facets?: boolean; sort_desc?: boolean }) => ({
	search: a.search?.trim() || undefined,
	includeFacets: a.include_facets || undefined,
	sortDesc: a.sort_desc || undefined,
});

/** The workspace to act on: the given one, else the credential's. */
export async function workspaceOf(client: TenkiClient, provided?: string): Promise<{ workspaceId?: string }> {
	const id = provided?.trim() || (await client.resolveOwner()).workspaceId;
	return id ? { workspaceId: id } : {};
}

export const seconds = (n?: number) => (n ? `${n}s` : undefined);

export function atLeastOne(tool: string, patch: Record<string, unknown>): void {
	if (!Object.values(patch).some((v) => v !== undefined)) throw new Error(`${tool}: pass at least one field to change — nothing was sent.`);
}

/** Say what an update made of two API calls had already done when the second one failed. */
export function afterPartialUpdate(e: unknown, partial: boolean, done: string): unknown {
	if (partial && e instanceof Error) e.message += ` ${done}`;
	return e;
}
