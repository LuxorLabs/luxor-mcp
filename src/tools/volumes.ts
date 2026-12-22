import { z } from "zod";

import { compact, filled, ok } from "../result.js";
import { defineTool } from "../tool.js";
import { afterPartialUpdate, atLeastOne, clearTagsSchema, listArgs, listQuery, newTagsSchema, page, pageArgs, pathSchema, protoEnum, protoEnums, searchSchema, sessionIdSchema, tagsPatch, workspaceIdSchema, workspaceOf } from "./common.js";

const volumeIdSchema = z.string().describe("Volume id.");
const sizeBytesSchema = z.number().int().min(1_048_576).max(107_374_182_400).describe("1 MiB to 100 GiB.");

export const volumeTools = [
	defineTool({
		name: "tenki_create_volume",
		title: "Create Volume",
		toolset: "volumes",
		kind: "additive",
		description: "Create a persistent disk that outlives sandboxes and can be attached to them.",
		input: { name: z.string().describe("Display name."), size_bytes: sizeBytesSchema, workspace_id: workspaceIdSchema },
		run: async (a, { client }) => ok(await client.control("CreateVolume", { ...(await workspaceOf(client, a.workspace_id)), name: a.name, sizeBytes: a.size_bytes })),
	}),
	defineTool({
		name: "tenki_get_volume",
		title: "Get Volume",
		toolset: "volumes",
		kind: "read",
		description: "Get one volume's size, state and attachments.",
		input: { volume_id: volumeIdSchema },
		run: async (a, { client }) => ok(await client.control("GetVolume", { volumeId: a.volume_id })),
	}),
	defineTool({
		name: "tenki_list_volumes",
		title: "List Volumes",
		toolset: "volumes",
		kind: "read",
		description: "List the workspace's volumes.",
		input: {
			search: searchSchema.describe("Match name or id."),
			states: z.array(z.enum(["AVAILABLE", "IN_USE", "DELETING", "DELETED"])).max(16).optional().describe("Only these states."),
			sort_by: z.enum(["NAME", "STATE", "SIZE_BYTES", "CREATED_AT"]).optional().describe("Sort field."),
			...listArgs,
			workspace_id: workspaceIdSchema,
			...pageArgs,
		},
		run: async (a, { client }) =>
			ok(
				await client.control(
					"ListVolumes",
					compact({ ...(await workspaceOf(client, a.workspace_id)), states: protoEnums("VOLUME_STATE", a.states), sortBy: a.sort_by && protoEnum("VOLUME_SORT_FIELD", a.sort_by), ...listQuery(a), ...page(a) }),
				),
			),
	}),
	defineTool({
		name: "tenki_update_volume",
		title: "Update Volume",
		toolset: "volumes",
		kind: "destructive",
		description: "Change a volume's name, tags or size. The size is fixed once the volume has been attached.",
		input: {
			volume_id: volumeIdSchema,
			name: z.string().min(1).max(64).optional().describe("Display name."),
			tags: newTagsSchema,
			clear_tags: clearTagsSchema,
			size_bytes: sizeBytesSchema.optional(),
		},
		gates: { clear_tags: { unlisted: true }, size_bytes: { replaces: "tenki_resize_volume" } },
		async run(a, { client }) {
			const patch = compact({ name: a.name, ...tagsPatch(a.tags, a.clear_tags) });
			atLeastOne("tenki_update_volume", { ...patch, size: a.size_bytes });
			let resp = a.size_bytes ? await client.control("ResizeVolume", { volumeId: a.volume_id, newSizeBytes: a.size_bytes }) : {};
			if (filled(patch)) {
				resp = await client.control("UpdateVolume", { volumeId: a.volume_id, ...patch }).catch((e) => {
					throw afterPartialUpdate(e, a.size_bytes !== undefined, "The volume was resized; only the name and tags are unchanged.");
				});
			}
			return ok(resp);
		},
	}),
	defineTool({
		name: "tenki_delete_volume",
		title: "Delete Volume",
		toolset: "volumes",
		kind: "destructive",
		description: "Permanently delete a volume and its data. Detach it first.",
		input: { volume_id: volumeIdSchema },
		run: async (a, { client }) => ok(await client.control("DeleteVolume", { volumeId: a.volume_id })),
	}),
	defineTool({
		name: "tenki_attach_volume",
		title: "Attach Volume",
		toolset: "volumes",
		kind: "additive",
		description: "Mount a volume in a running sandbox.",
		input: { session_id: sessionIdSchema, volume_id: volumeIdSchema, mount_path: pathSchema.describe("Absolute, e.g. /mnt/data."), read_only: z.boolean().optional().describe("Default false.") },
		run: async (a, { client }) =>
			ok(
				await client.control("AttachVolume", {
					sessionId: a.session_id,
					// proto field is `readonly` (one word); `readOnly` is discarded by the API.
					volume: compact({ volumeId: a.volume_id, mountPath: a.mount_path, readonly: a.read_only }),
				}),
			),
	}),
	defineTool({
		name: "tenki_detach_volume",
		title: "Detach Volume",
		toolset: "volumes",
		kind: "destructive",
		description: "Unmount a volume from a sandbox and save it back to storage. Refused while an earlier save is still pending.",
		input: {
			session_id: sessionIdSchema,
			volume_id: volumeIdSchema,
			force: z.boolean().optional().describe("Unplug it even if the sandbox cannot unmount it; unflushed writes are lost."),
		},
		run: async (a, { client }) => ok(await client.control("DetachVolume", compact({ sessionId: a.session_id, volumeId: a.volume_id, forceDetach: a.force || undefined }))),
	}),
	defineTool({
		name: "tenki_resize_volume",
		title: "Resize Volume",
		toolset: "legacy",
		supersededBy: "tenki_update_volume",
		kind: "destructive",
		description: "Use tenki_update_volume with size_bytes.",
		input: { volume_id: volumeIdSchema, size_bytes: sizeBytesSchema },
		run: async (a, { client }) => ok(await client.control("ResizeVolume", { volumeId: a.volume_id, newSizeBytes: a.size_bytes })),
	}),
];
