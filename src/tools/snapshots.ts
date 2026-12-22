import { z } from "zod";

import { compact, filled, ok, snapshotRows } from "../result.js";
import { defineTool } from "../tool.js";
import { atLeastOne, clearTagsSchema, expiresAtSchema, newTagsSchema, page, pageArgs, sessionIdSchema, tagsPatch, verboseSchema, workspaceIdSchema, workspaceOf } from "./common.js";

const snapshotIdSchema = z.string().describe("Snapshot id.");

const listSnapshots = defineTool({
	name: "tenki_list_snapshots",
	title: "List Snapshots",
	toolset: "core",
	kind: "read",
	description: "List snapshots: this credential's by default, or those of one sandbox, of a whole workspace, or whose sandbox is gone.",
	input: {
		scope: z.enum(["mine", "workspace", "dangling"]).optional().describe("Default mine. dangling: the source sandbox no longer exists."),
		session_id: sessionIdSchema.optional().describe("Only snapshots of this sandbox."),
		workspace_id: workspaceIdSchema,
		...pageArgs,
		verbose: verboseSchema,
	},
	gates: { session_id: { replaces: "tenki_list_session_snapshots" }, workspace_id: { replaces: "tenki_list_workspace_snapshots" }, scope: { replaces: ["tenki_list_workspace_snapshots", "tenki_list_dangling_snapshots"] } },
	async run(a, { client }) {
		const chosen = [a.session_id !== undefined, a.scope === "dangling", a.scope === "workspace" || a.workspace_id !== undefined].filter(Boolean).length;
		if (chosen > 1) throw new Error("tenki_list_snapshots: pass only one of session_id, scope: dangling, or scope: workspace / workspace_id.");
		const paging = compact(page(a));
		const resp = a.session_id
			? await client.control("ListSessionSnapshots", { sessionId: a.session_id, ...paging })
			: a.scope === "dangling"
				? await client.control("ListDanglingSnapshots", paging)
				: a.scope === "workspace" || a.workspace_id
					? await client.control("ListWorkspaceSnapshots", { ...(await workspaceOf(client, a.workspace_id)), ...paging })
					: await client.control("ListSnapshots", paging);
		return ok(snapshotRows(resp, a.verbose));
	},
});

export const snapshotTools = [
	defineTool({
		name: "tenki_create_snapshot",
		title: "Create Snapshot",
		toolset: "core",
		kind: "additive",
		description: "Save a running sandbox's memory and disk, without its attached volumes, so new sandboxes can start from it with tenki_create_sandbox snapshot_id. The sandbox keeps running.",
		input: {
			session_id: sessionIdSchema,
			name: z.string().optional().describe("Display name."),
			expires_at: expiresAtSchema,
			store_raw_image: z.boolean().optional().describe("Also keep a downloadable raw disk image."),
			async: z.boolean().optional().describe("Return at once and poll tenki_get_snapshot for READY (default false)."),
		},
		run: async (a, { client }) =>
			ok(
				await client.control(
					"CreateSnapshot",
					compact({ sessionId: a.session_id, name: filled(a.name), expiresAt: filled(a.expires_at), storeRawImage: a.store_raw_image, async: a.async || undefined }),
				),
			),
	}),
	defineTool({
		name: "tenki_get_snapshot",
		title: "Get Snapshot",
		toolset: "core",
		kind: "read",
		description: "Get one snapshot's state, size and expiry.",
		input: { snapshot_id: snapshotIdSchema },
		run: async (a, { client }) => ok(await client.control("GetSnapshot", { snapshotId: a.snapshot_id })),
	}),
	listSnapshots,
	defineTool({
		name: "tenki_delete_snapshot",
		title: "Delete Snapshot",
		toolset: "core",
		kind: "destructive",
		description: "Permanently delete a snapshot. Sandboxes already started from it are not affected.",
		input: { snapshot_id: snapshotIdSchema },
		run: async (a, { client }) => {
			const { snapshot } = await client.control("DeleteSnapshot", { snapshotId: a.snapshot_id });
			return ok({ snapshot: compact({ id: a.snapshot_id, name: snapshot?.name, state: snapshot?.state }) });
		},
	}),
	defineTool({
		name: "tenki_update_snapshot",
		title: "Update Snapshot",
		toolset: "snapshots",
		kind: "destructive",
		description: "Change a snapshot's name, tags or expiry. An expired one cannot be changed, and one made by pausing keeps its expiry.",
		input: {
			snapshot_id: snapshotIdSchema,
			name: z.string().max(64).optional().describe("Display name."),
			expires_at: z.string().optional().describe("New RFC 3339 expiry."),
			clear_expires_at: z.boolean().optional().describe("Keep it indefinitely."),
			tags: newTagsSchema,
			clear_tags: clearTagsSchema,
		},
		gates: { clear_tags: { unlisted: true } },
		run: async (a, { client }) => {
			if (a.expires_at !== undefined && a.clear_expires_at) {
				throw new Error("tenki_update_snapshot: pass either expires_at or clear_expires_at, not both — clear would win and the new expiry would be silently dropped.");
			}
			const patch = compact({ name: a.name, expiresAt: a.expires_at, clearExpiresAt: a.clear_expires_at || undefined, ...tagsPatch(a.tags, a.clear_tags) });
			atLeastOne("tenki_update_snapshot", patch);
			return ok(await client.control("UpdateSnapshot", { snapshotId: a.snapshot_id, ...patch }));
		},
	}),
	defineTool({
		name: "tenki_get_snapshot_download_url",
		title: "Get Snapshot Download URL",
		toolset: "snapshots",
		kind: "read",
		description: "Get a short-lived signed URL for a snapshot's raw disk image. Only for snapshots created with store_raw_image.",
		input: { snapshot_id: snapshotIdSchema },
		run: async (a, { client }) => ok(await client.control("GetSnapshotDownloadURL", { snapshotId: a.snapshot_id })),
	}),

	defineTool({
		name: "tenki_list_session_snapshots",
		title: "List Sandbox Snapshots",
		toolset: "legacy",
		supersededBy: "tenki_list_snapshots",
		kind: "read",
		description: "Use tenki_list_snapshots with session_id.",
		input: { session_id: sessionIdSchema, ...pageArgs },
		run: async (a, { client }) => ok(snapshotRows(await client.control("ListSessionSnapshots", compact({ sessionId: a.session_id, ...page(a) })))),
	}),
	defineTool({
		name: "tenki_list_dangling_snapshots",
		title: "List Dangling Snapshots",
		toolset: "legacy",
		supersededBy: "tenki_list_snapshots",
		kind: "read",
		description: "Use tenki_list_snapshots with scope dangling.",
		input: pageArgs,
		run: async (a, { client }) => ok(snapshotRows(await client.control("ListDanglingSnapshots", compact(page(a))))),
	}),
	defineTool({
		name: "tenki_list_workspace_snapshots",
		title: "List Workspace Snapshots",
		toolset: "legacy",
		supersededBy: "tenki_list_snapshots",
		kind: "read",
		description: "Use tenki_list_snapshots with scope workspace.",
		input: { workspace_id: workspaceIdSchema, ...pageArgs },
		run: async (a, { client }) => ok(snapshotRows(await client.control("ListWorkspaceSnapshots", compact({ ...(await workspaceOf(client, a.workspace_id)), ...page(a) })))),
	}),
];
