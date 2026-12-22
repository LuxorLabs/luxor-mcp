import { z } from "zod";

import { ok } from "../result.js";
import { defineTool } from "../tool.js";
import { workspaceIdSchema, workspaceOf } from "./common.js";

export const workspaceTools = [
	defineTool({
		name: "tenki_whoami",
		title: "Show Current Identity",
		toolset: "core",
		kind: "read",
		description: "Show the user or key this connection acts as and the workspaces it can use.",
		input: {},
		run: async (_a, { client }) => ok(await client.control("WhoAmI", {})),
	}),
	defineTool({
		name: "tenki_get_workspace_usage",
		title: "Get Workspace Usage",
		toolset: "core",
		kind: "read",
		description: "Compare the workspace's running sandboxes, snapshots, volumes, storage and preview URLs with its plan limits.",
		input: { workspace_id: workspaceIdSchema },
		run: async (a, { client }) => ok(await client.control("GetWorkspaceSandboxUsage", await workspaceOf(client, a.workspace_id))),
	}),
	defineTool({
		name: "tenki_list_ci_runner_sizes",
		title: "List CI Runner Sizes",
		toolset: "admin",
		kind: "read",
		description: "List the runs-on labels Luxor CI offers this workspace with their vCPUs and memory, and the default label.",
		input: { workspace_id: workspaceIdSchema },
		async run(a, { client }) {
			const resp = await client.control("ListCIRunnerSizes", await workspaceOf(client, a.workspace_id));
			// protojson omits empty fields, so a workspace without sizes would come back as {}.
			return ok({ ...resp, sizes: resp.sizes ?? [], defaultRunsOnLabel: resp.defaultRunsOnLabel ?? "" });
		},
	}),
	defineTool({
		name: "tenki_get_workspace_preview_domains",
		title: "Get Wildcard Preview Domains",
		toolset: "admin",
		kind: "read",
		description: "Show whether wildcard preview domains are on, their hostnames and certificates, and how many preview URLs use them.",
		input: { workspace_id: workspaceIdSchema },
		run: async (a, { client }) => ok(await client.control("GetWorkspacePreviewDomains", await workspaceOf(client, a.workspace_id))),
	}),
	defineTool({
		name: "tenki_update_workspace_preview_domains",
		title: "Update Wildcard Preview Domains",
		toolset: "admin",
		kind: "destructive",
		description: "Turn wildcard preview domains on (Pro plan) or off. Off releases the certificates, so URLs that use them stop working: check tenki_get_workspace_preview_domains first.",
		input: { enabled: z.boolean().describe("Turn wildcard domains on or off."), workspace_id: workspaceIdSchema },
		run: async (a, { client }) => ok(await client.control("UpdateWorkspacePreviewDomains", { ...(await workspaceOf(client, a.workspace_id)), enabled: a.enabled })),
	}),
];
