import { z } from "zod";

import { compact, filled, ok } from "../result.js";
import { defineTool } from "../tool.js";
import { expiresAtSchema, listArgs, listQuery, page, pageArgs, portSchema, protoEnum, protoEnums, searchSchema, sessionIdSchema, slugSchema, verboseSchema, workspaceIdSchema, workspaceOf } from "./common.js";

/** The sandbox web terminal (ttyd) port. */
const WEB_TERMINAL_PORT = 7681;

const urlIdSchema = z.string().min(1).describe("Preview URL id.");

/** Row without the viewer token, which grants access to an authenticated preview. */
const urlRow = (u: Record<string, unknown>) =>
	compact({ id: u.id, slug: u.slug, previewUrl: u.previewUrl, port: u.port, sessionId: u.sessionId, sessionName: u.sessionName, sessionState: u.sessionState, expiresAt: u.expiresAt });

export const previewTools = [
	defineTool({
		name: "tenki_expose_port",
		title: "Expose Port",
		toolset: "core",
		kind: "additive",
		description: "Give a sandbox port a public URL that anyone with the link can open. The sandbox must have been created with allow_inbound.",
		input: { session_id: sessionIdSchema, port: portSchema, slug: slugSchema.optional().describe("Subdomain; generated when omitted."), expires_at: expiresAtSchema },
		run: async (a, { client }) =>
			ok(await client.control("ExposePort", compact({ sessionId: a.session_id, port: a.port, slug: a.slug, expiresAt: a.expires_at }))),
	}),
	defineTool({
		name: "tenki_list_preview_urls",
		title: "List Preview URLs",
		toolset: "core",
		kind: "read",
		description: "List the workspace's public URLs with the sandbox and port each one points to.",
		input: {
			session_id: sessionIdSchema.optional().describe("Only URLs of this sandbox."),
			search: searchSchema.describe("Match slug or id."),
			states: z.array(z.enum(["UNBOUND", "BOUND", "OFFLINE", "ORPHANED"])).max(16).optional().describe("OFFLINE: sandbox not running. ORPHANED: sandbox gone."),
			sort_by: z.enum(["SLUG", "STATE", "CREATED_AT"]).optional().describe("Sort field."),
			...listArgs,
			workspace_id: workspaceIdSchema,
			...pageArgs,
			verbose: verboseSchema,
		},
		async run(a, { client }) {
			// session_id already scopes the query, so the default workspace is not looked up for it.
			const scope = a.session_id ? compact({ workspaceId: filled(a.workspace_id) }) : await workspaceOf(client, a.workspace_id);
			const resp = await client.control(
				"ListPreviewUrls",
				compact({ ...scope, sessionId: a.session_id, states: protoEnums("PREVIEW_URL_BINDING_STATE", a.states), sortBy: a.sort_by && protoEnum("PREVIEW_URL_SORT_FIELD", a.sort_by), ...listQuery(a), ...page(a) }),
			);
			const urls = Array.isArray(resp.previewUrls) ? resp.previewUrls : [];
			return ok(compact({ previewUrls: a.verbose ? urls : urls.map(urlRow), nextPageToken: filled(resp.nextPageToken), facets: resp.facets }));
		},
	}),
	defineTool({
		name: "tenki_delete_preview_url",
		title: "Delete Preview URL",
		toolset: "core",
		kind: "destructive",
		description: "Take a public URL offline for good. The sandbox and its server keep running.",
		input: { preview_url_id: urlIdSchema },
		run: async (a, { client }) => ok(await client.control("DeletePreviewUrl", { previewUrlId: a.preview_url_id })),
	}),
	defineTool({
		name: "tenki_open_preview",
		title: "Open Authenticated Preview",
		toolset: "previews",
		// Opening the same port again replaces its earlier preview.
		kind: "destructive",
		description: `Get a private preview URL and viewer token for a port, instead of a public one. Port ${WEB_TERMINAL_PORT} is a browser terminal. Replaces the port's earlier private preview.`,
		input: { session_id: sessionIdSchema, port: portSchema.describe("Any port except 22."), expires_at: expiresAtSchema },
		run: async (a, { client }) => ok(await client.control("OpenPreview", compact({ sessionId: a.session_id, port: a.port, expiresAt: a.expires_at }))),
	}),
	defineTool({
		name: "tenki_get_preview_url",
		title: "Get Preview URL",
		toolset: "previews",
		kind: "read",
		description: "Get one preview URL by id or slug.",
		input: { preview_url_id: urlIdSchema.optional(), slug: slugSchema.optional().describe("Its subdomain.") },
		async run(a, { client }) {
			if ((a.preview_url_id === undefined) === (a.slug === undefined)) throw new Error("tenki_get_preview_url: pass exactly one of preview_url_id or slug.");
			return ok(await client.control("GetPreviewUrl", a.preview_url_id ? { previewUrlId: a.preview_url_id } : { slug: a.slug }));
		},
	}),
	defineTool({
		name: "tenki_bind_preview_url",
		title: "Bind Preview URL",
		toolset: "previews",
		kind: "destructive",
		description: "Point an existing preview URL at a sandbox port, replacing what it pointed to.",
		input: { preview_url_id: urlIdSchema, session_id: sessionIdSchema, port: portSchema, expires_at: z.string().optional().describe("New RFC 3339 expiry; needed if the URL has expired.") },
		run: async (a, { client }) =>
			ok(await client.control("BindPreviewUrl", compact({ previewUrlId: a.preview_url_id, sessionId: a.session_id, port: a.port, expiresAt: a.expires_at }))),
	}),
	defineTool({
		name: "tenki_unbind_preview_url",
		title: "Unbind Preview URL",
		toolset: "previews",
		kind: "destructive",
		description: "Disconnect a preview URL from its sandbox but keep the slug to bind again.",
		input: { preview_url_id: urlIdSchema },
		run: async (a, { client }) => ok(await client.control("UnbindPreviewUrl", { previewUrlId: a.preview_url_id })),
	}),
	defineTool({
		name: "tenki_touch_preview",
		title: "Keep Preview Alive",
		toolset: "previews",
		kind: "additive",
		description: "Keep a private preview from being closed as idle.",
		input: { preview_token: z.string().describe("Token from tenki_open_preview.") },
		run: async (a, { client }) => ok(await client.control("TouchPreview", { previewToken: a.preview_token })),
	}),
	defineTool({
		name: "tenki_resolve_preview_token",
		title: "Resolve Preview Token",
		toolset: "previews",
		kind: "read",
		description: "Find the sandbox and port a preview token belongs to.",
		input: { token: z.string().describe("Preview token.") },
		run: async (a, { client }) => ok(await client.control("ResolvePreviewToken", { token: a.token })),
	}),

	defineTool({
		name: "tenki_create_preview_url",
		title: "Create Preview URL",
		toolset: "legacy",
		supersededBy: "tenki_expose_port",
		kind: "additive",
		description: "Use tenki_expose_port with slug.",
		input: { session_id: sessionIdSchema, port: portSchema, slug: slugSchema, expires_at: expiresAtSchema },
		run: async (a, { client }) => ok(await client.control("CreatePreviewUrl", compact({ sessionId: a.session_id, port: a.port, slug: a.slug, expiresAt: a.expires_at }))),
	}),
	defineTool({
		name: "tenki_list_exposed_ports",
		title: "List Exposed Ports",
		toolset: "legacy",
		supersededBy: "tenki_list_preview_urls",
		kind: "read",
		description: "Use tenki_list_preview_urls with session_id.",
		input: { session_id: sessionIdSchema },
		run: async (a, { client }) => ok(await client.control("ListExposedPorts", { sessionId: a.session_id })),
	}),
	defineTool({
		name: "tenki_unexpose_port",
		title: "Unexpose Port",
		toolset: "legacy",
		supersededBy: "tenki_delete_preview_url",
		kind: "destructive",
		description: "Use tenki_delete_preview_url.",
		input: { session_id: sessionIdSchema, port: portSchema },
		run: async (a, { client }) => ok(await client.control("UnexposePort", { sessionId: a.session_id, port: a.port })),
	}),
];
