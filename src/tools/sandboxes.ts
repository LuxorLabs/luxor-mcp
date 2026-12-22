import { z } from "zod";

import type { TenkiClient } from "../client.js";
import { isClientAbort } from "../errors.js";
import { compact, filled, ok, sessionAck, sessionDetail, sessionRows } from "../result.js";
import { defineTool } from "../tool.js";
import {
	afterPartialUpdate,
	atLeastOne,
	clearTagsSchema,
	envSchema,
	listArgs,
	listQuery,
	newTagsSchema,
	page,
	pageArgs,
	pathSchema,
	protoEnum,
	protoEnums,
	searchSchema,
	seconds,
	sessionIdSchema,
	tagFilterSchema,
	tagsPatch,
	tagsSchema,
	uuidPattern,
	verboseSchema,
	workspaceIdSchema,
	workspaceOf,
} from "./common.js";
import { allowedPortsSchema, egressBodyToWire, httpRulesSchema, interceptHttpsSchema, policyNameSchema } from "./network.js";

const SESSION_STATES = ["CREATING", "RUNNING", "PAUSING", "PAUSED", "RESUMING", "TERMINATING", "TERMINATED", "USER_SHUTDOWN"] as const;
const SESSION_SORT = ["NAME", "STATE", "CREATED_AT", "CPU_CORES", "MEMORY_MB", "DISK_SIZE_GB", "EXPIRATION", "SNAPSHOT_STORAGE"] as const;

const unique = (xs: readonly unknown[]) => new Set(xs).size === xs.length;

// wake_on_connect and ephemeral_pause_policy exist in the proto but the API answers Unimplemented.
const tailnetFields = {
	connection_id: z.string().regex(uuidPattern, "connection_id is a UUID").optional().describe("Tailscale connection saved in the dashboard."),
	connection_revision: z.number().int().min(1).max(4294967295).optional().describe("Refuse if the connection changed since this revision."),
	provider: z.enum(["tailscale"]).optional(),
	hostname: z
		.string()
		.max(63)
		.regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/, "lowercase letters, digits and hyphens")
		.optional(),
	tags: z
		.array(z.string().regex(/^tag:[a-z0-9-]+$/, "tags look like tag:name").max(128))
		.max(16)
		.refine(unique, "tags must be unique")
		.optional()
		.describe("ACL tags, tag:name form."),
	ephemeral: z.boolean().optional(),
	accept_routes: z.boolean().optional(),
	expose_ports: z.array(z.number().int().min(1).max(65535)).max(32).refine(unique, "ports must be unique").optional().describe("Ports reachable from the tailnet."),
	wait_for_online: z.boolean().optional().describe("Return only once the node is online."),
};
const tailnetSchema = z
	.strictObject({
		...tailnetFields,
		auth_key: z.string().min(1).max(4096).optional(),
		control_url: z
			.string()
			.max(2048)
			.regex(/^https:\/\/[^\s#@]+$/, "must be an https URL without userinfo or fragment")
			.optional(),
		exit_node: z.string().max(256).optional(),
		exit_policy: z.enum(["TENKI_ALLOWLIST", "EXIT_NODE_MANAGED"]).optional(),
	})
	.refine((t) => (t.auth_key !== undefined) !== (t.connection_id !== undefined), "pass exactly one of auth_key or connection_id")
	.refine((t) => t.connection_revision === undefined || t.connection_id !== undefined, "connection_revision requires connection_id")
	.refine(
		(t) => t.connection_id === undefined || (!t.control_url && !t.exit_node && t.exit_policy !== "EXIT_NODE_MANAGED"),
		"a saved Tailscale connection does not take control_url, exit_node or EXIT_NODE_MANAGED",
	)
	.refine((t) => t.exit_policy !== "EXIT_NODE_MANAGED" || !!t.exit_node, "exit_policy EXIT_NODE_MANAGED requires exit_node");
type Tailnet = z.infer<typeof tailnetSchema>;

const tailnetToWire = (t: Tailnet) =>
	compact({
		authKey: t.auth_key,
		profileId: t.connection_id,
		profileRevision: t.connection_revision,
		provider: t.provider,
		hostname: filled(t.hostname),
		tags: filled(t.tags),
		ephemeral: t.ephemeral || undefined,
		controlUrl: filled(t.control_url),
		exitNode: filled(t.exit_node),
		acceptRoutes: t.accept_routes || undefined,
		exposePorts: filled(t.expose_ports),
		waitForOnline: t.wait_for_online || undefined,
		exitPolicy: t.exit_policy && protoEnum("TAILNET_EXIT_POLICY", t.exit_policy),
	});

const secretFileSchema = z
	.strictObject({
		path: pathSchema.describe("Absolute path to write."),
		secret_name: z.string().min(1).optional().describe("Workspace secret to write there."),
		content: z.string().optional().describe("Literal text instead of a secret."),
	})
	.refine((f) => (f.secret_name !== undefined) !== (f.content !== undefined), "pass exactly one of secret_name or content");

const MAX_ENV_PAIRS = 64;
const pairLimit = (o: Record<string, string>) => Object.keys(o).length <= MAX_ENV_PAIRS;
const boundedEnvSchema = z
	.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).max(128), z.string().max(8192))
	.refine(pairLimit, `at most ${MAX_ENV_PAIRS} pairs`)
	.optional();

const createInput = {
	name: z.string().max(64).optional().describe("Display name."),
	cpu_cores: z.number().int().min(1).max(128).optional().describe("Default 2."),
	memory_mb: z
		.number()
		.int()
		.min(128)
		.max(524288)
		.refine((n) => n % 2 === 0, "memory_mb must be aligned to 2 MiB (even)")
		.optional()
		.describe("Even number, at least 256 (default 4096)."),
	disk_size_gb: z.number().int().min(5).max(100).optional().describe("Default 5."),
	max_duration_seconds: z.number().int().positive().optional().describe("Pause it after this long."),
	idle_timeout_minutes: z.number().int().min(0).optional().describe("Pause it when idle this long; 0 disables. Fixed at creation."),
	sticky: z.boolean().optional().describe("No lifetime cap and no idle timeout."),
	snapshot_id: z.string().optional().describe("Boot from a snapshot."),
	image: z.string().optional().describe("Boot from a template image: workspace/name, or a build's imageDigestRef."),
	container_image: z.string().min(1).max(512).optional().describe("Boot from a container image, e.g. node:22-slim. The first use of an image takes minutes."),
	clone_repo_url: z.string().optional().describe("Git repository to clone at boot."),
	env: envSchema,
	allow_inbound: z.boolean().optional().describe("Needed to expose ports (default false)."),
	allow_outbound: z.boolean().optional().describe("Internet access (default true, or the snapshot's setting)."),
	egress_allow_domains: z.array(z.string().max(253)).max(256).optional().describe("Allow outbound traffic only to these hosts; '*.example.com' matches one label."),
	tags: tagsSchema,
	metadata: z.record(z.string(), z.string()).optional().describe("Key-value notes kept with it."),
	workspace_id: workspaceIdSchema,
	wait_ready: z.boolean().optional().describe("Wait until it is running (default true)."),
	egress_allow_cidrs: z.array(z.string().max(18)).max(64).optional().describe("Allowed IPv4 prefixes."),
	egress_intercept_https: interceptHttpsSchema.optional(),
	egress_http_rules: httpRulesSchema.optional(),
	egress_allowed_ports: allowedPortsSchema.optional(),
	egress_policies: z.array(policyNameSchema).max(16).optional().describe("Saved egress policies to pin, merged with the egress_* fields."),
	tailnet: tailnetSchema.optional().describe("Join a Tailscale tailnet at boot. Such a sandbox cannot be paused."),
	disable_tailnet: z.boolean().optional().describe("Do not join the workspace's default Tailscale connection."),
	volumes: z
		.array(z.strictObject({ volume_id: z.string(), mount_path: pathSchema.describe("Absolute, e.g. /mnt/data."), read_only: z.boolean().optional() }))
		.optional()
		.describe("Volumes to attach at boot."),
	ssh_authorized_keys: z.array(z.string().min(1)).optional().describe("SSH public keys to authorize."),
	template_spec_id: z.string().optional().describe("Run a typed template's current spec without building it."),
	setup_env: boundedEnvSchema.describe("Env for template setup steps only."),
	setup_secrets: boundedEnvSchema,
	secret_overrides: z.record(z.string(), z.string()).refine(pairLimit, `at most ${MAX_ENV_PAIRS} pairs`).optional().describe("Runtime secret name declared by the image, to the workspace secret to use."),
	secret_files: z.array(secretFileSchema).max(32).optional().describe("Files to write at boot from workspace secrets."),
	secret_policies: z.array(policyNameSchema).max(64).optional().describe("Saved secret access policies: they inject secrets into matching requests without exposing them to the sandbox."),
};

const createSandbox = defineTool({
	name: "tenki_create_sandbox",
	title: "Create Sandbox",
	toolset: "core",
	kind: "additive",
	description: "Create a sandbox and return its id. Boots in about 2 seconds from the default image (Ubuntu with common toolchains), a snapshot, a template image or a container image.",
	input: createInput,
	gates: {
		egress_allow_cidrs: { toolset: "network" },
		egress_intercept_https: { toolset: "network" },
		egress_http_rules: { toolset: "network" },
		egress_allowed_ports: { toolset: "network" },
		egress_policies: { toolset: "network" },
		tailnet: { toolset: "network", advertise: z.strictObject({ ...tailnetFields, connection_id: tailnetFields.connection_id.unwrap() }).optional().describe("Join a Tailscale tailnet at boot. Such a sandbox cannot be paused.") },
		disable_tailnet: { toolset: "network" },
		clone_repo_url: { replaces: "tenki_git_clone" },
		volumes: { toolset: "volumes", replaces: "tenki_attach_volume" },
		ssh_authorized_keys: { toolset: "ssh", replaces: "tenki_update_ssh_keys" },
		template_spec_id: { toolset: "templates" },
		setup_env: { toolset: "templates" },
		setup_secrets: { unlisted: true },
		secret_overrides: { toolset: "templates" },
		secret_files: { toolset: "templates" },
		secret_policies: { toolset: "templates" },
	},
	async run(a, { client, signal }) {
		const tool = "tenki_create_sandbox";
		const egressPolicies = filled(a.egress_policies);
		// Named policies are merged with the inline fields server-side, so standalone checks only apply without them.
		const egress = egressBodyToWire(
			tool,
			{
				allow_domains: a.egress_allow_domains,
				allow_cidrs: a.egress_allow_cidrs,
				intercept_https: a.egress_intercept_https,
				http_rules: a.egress_http_rules,
				allowed_ports: a.egress_allowed_ports,
			},
			!egressPolicies,
		);
		if ((egress || egressPolicies) && a.allow_outbound === false) {
			throw new Error(`${tool}: egress_* fields and egress_policies cannot be combined with allow_outbound: false — that blocks all egress, so the allowlist would never apply.`);
		}
		if (a.disable_tailnet && a.tailnet) throw new Error(`${tool}: pass tailnet or disable_tailnet, not both.`);
		const sources = [a.snapshot_id && "snapshot_id", a.image && "image", a.container_image && "container_image", a.template_spec_id && "template_spec_id"].filter(Boolean);
		if (a.container_image && sources.length > 1) throw new Error(`${tool}: pass only one of ${sources.join(", ")}.`);

		const wait = a.wait_ready !== false;
		const owner = await client.resolveOwner();
		// allow_inbound / allow_outbound have presence semantics, so an explicit false is sent.
		const body = compact({
			ownerType: filled(owner.ownerType),
			ownerId: filled(owner.ownerId),
			workspaceId: filled(a.workspace_id ?? owner.workspaceId),
			name: filled(a.name),
			cpuCores: a.cpu_cores,
			memoryMb: a.memory_mb,
			diskSizeGb: a.disk_size_gb,
			maxDuration: seconds(a.max_duration_seconds),
			idleTimeoutMinutes: a.idle_timeout_minutes,
			sticky: a.sticky,
			cloneRepoUrl: filled(a.clone_repo_url),
			allowOutbound: a.allow_outbound,
			allowInbound: a.allow_inbound,
			egress,
			egressPolicies,
			snapshotId: filled(a.snapshot_id),
			registryRef: filled(a.image),
			containerImage: a.container_image ? { ref: a.container_image } : undefined,
			templateSpecId: filled(a.template_spec_id),
			setupEnv: filled(a.setup_env),
			setupSecrets: filled(a.setup_secrets),
			secretOverrides: filled(a.secret_overrides),
			secretFiles: filled(a.secret_files)?.map((f) => ({ path: f.path, ...(f.secret_name !== undefined ? { raw: { name: f.secret_name } } : { content: f.content }) })),
			secretPolicies: filled(a.secret_policies),
			tailnet: a.tailnet && tailnetToWire(a.tailnet),
			disableTailnet: a.disable_tailnet || undefined,
			// proto field is `readonly` (one word); `readOnly` is discarded by the API.
			volumes: filled(a.volumes)?.map((v) => compact({ volumeId: v.volume_id, mountPath: v.mount_path, readonly: v.read_only })),
			sshAuthorizedKeys: filled(a.ssh_authorized_keys),
			metadata: filled(a.metadata),
			tags: filled(a.tags),
			env: filled(a.env),
			waitReady: wait || undefined,
		});
		const { session, warnings } = await client.createSession(body, signal);
		return ok({ session: sessionDetail(wait ? await client.untilRunning(session, signal) : session), ...(warnings.length ? { warnings } : {}) });
	},
});

const fromScope = { replaces: "tenki_list_workspace_sandboxes" } as const;
const workspaceListArgs = {
	search: searchSchema.describe("Match name, id, snapshot or image."),
	states: z.array(z.enum(SESSION_STATES)).max(16).optional().describe("Only these states."),
	sort_by: z.enum(SESSION_SORT).optional().describe("Default: newest first."),
	...listArgs,
	workspace_id: workspaceIdSchema,
	...pageArgs,
};

async function listWorkspaceSandboxes(client: TenkiClient, a: { workspace_id?: string; include_terminated?: boolean; state?: string; states?: string[]; tags?: string[]; sticky?: boolean; order?: string; sort_by?: string; search?: string; include_facets?: boolean; sort_desc?: boolean; page_size?: number; page_token?: string }) {
	return client.control(
		"ListWorkspaceSandboxes",
		compact({
			...(await workspaceOf(client, a.workspace_id)),
			includeTerminated: a.include_terminated || undefined,
			state: a.state && protoEnum("SESSION_STATE", a.state),
			states: protoEnums("SESSION_STATE", a.states),
			tags: filled(a.tags),
			sticky: a.sticky,
			order: a.order && protoEnum("SANDBOX_LIST_ORDER", a.order),
			sortBy: a.sort_by && protoEnum("SANDBOX_SORT_FIELD", a.sort_by),
			...listQuery(a),
			...page(a),
		}),
	);
}

const listSandboxes = defineTool({
	name: "tenki_list_sandboxes",
	title: "List Sandboxes",
	toolset: "core",
	kind: "read",
	description: "List this credential's sandboxes, or everyone's in the workspace with scope workspace. Newest first unless sort_by is given.",
	input: {
		scope: z.enum(["mine", "workspace"]).optional().describe("Default mine. page_token, include_facets and workspace_id imply workspace."),
		include_terminated: z.boolean().optional().describe("Default false."),
		tags: tagFilterSchema,
		sticky: z.boolean().optional().describe("Only sticky, or only non-sticky."),
		...workspaceListArgs,
		verbose: verboseSchema,
	},
	gates: { scope: fromScope, include_facets: fromScope, workspace_id: fromScope, page_token: fromScope },
	async run(a, { client }) {
		const args = {
			...a,
			include_terminated: a.include_terminated || a.states?.includes("TERMINATED"),
			sort_by: a.sort_by ?? (a.sort_desc === undefined ? undefined : ("CREATED_AT" as const)),
		};
		const workspaceOnly = [a.include_facets && "include_facets", a.workspace_id && "workspace_id", a.page_token && "page_token"].filter(Boolean);
		if (a.scope === "mine" && workspaceOnly.length) throw new Error(`tenki_list_sandboxes: ${workspaceOnly.join(", ")} needs scope: workspace.`);
		if (a.scope !== "workspace" && a.sort_by === "SNAPSHOT_STORAGE") throw new Error("tenki_list_sandboxes: sort_by SNAPSHOT_STORAGE needs scope: workspace.");
		if (a.scope === "workspace" || workspaceOnly.length) return ok(sessionRows(await listWorkspaceSandboxes(client, args), a.verbose));
		return ok(await listOwnSandboxes(client, args));
	},
});

const SORT_VALUE: Record<Exclude<(typeof SESSION_SORT)[number], "SNAPSHOT_STORAGE">, (s: Record<string, any>) => string | number | undefined> = {
	NAME: (s) => s.name,
	STATE: (s) => s.state,
	CREATED_AT: (s) => s.createdAt && Date.parse(s.createdAt),
	CPU_CORES: (s) => s.cpuCores,
	MEMORY_MB: (s) => s.memoryMb,
	DISK_SIZE_GB: (s) => s.diskSizeGb,
	EXPIRATION: (s) => s.timeoutAt && Date.parse(s.timeoutAt),
};
/** The most rows ListSessions returns. */
const OWN_LIMIT = 100;

/** ListSessions ignores page tokens and has no search, state filter or sort, so those run here over its newest rows. */
async function listOwnSandboxes(client: TenkiClient, a: { search?: string; states?: string[]; sort_by?: string; sort_desc?: boolean; include_terminated?: boolean; tags?: string[]; sticky?: boolean; page_size?: number; verbose?: boolean }) {
	const size = a.page_size ?? 20;
	const search = a.search?.trim().toLowerCase();
	const local = !!(search || a.states?.length || a.sort_by);
	const fetched = local ? OWN_LIMIT : size;
	const { nextPageToken: _unused, ...resp } = await client.control("ListSessions", compact({ includeTerminated: a.include_terminated || undefined, tags: filled(a.tags), sticky: a.sticky, pageSize: fetched }));
	const all: Record<string, any>[] = Array.isArray(resp.sessions) ? resp.sessions : [];
	const states = a.states?.length ? new Set(protoEnums("SESSION_STATE", a.states)) : undefined;
	const matching = all.filter((s) => (!states || states.has(s.state)) && (!search || [s.name, s.id, s.snapshotId, s.sourceRegistryRef, s.containerImage?.ref].some((v) => String(v ?? "").toLowerCase().includes(search))));
	const value = SORT_VALUE[a.sort_by as keyof typeof SORT_VALUE];
	if (value) {
		const dir = a.sort_desc ? -1 : 1;
		matching.sort((x, y) => {
			const [p, q] = [value(x), value(y)];
			if (p === undefined || q === undefined) return Number(p === undefined) - Number(q === undefined);
			return p === q ? 0 : p < q ? -dir : dir;
		});
	}
	const sessions = matching.slice(0, size);
	const notes = [
		matching.length > size && `Showing ${size} of ${matching.length}.`,
		all.length >= fetched && `Only the newest ${fetched} sandboxes were looked at; ${fetched < OWN_LIMIT ? "raise page_size (max 100), or use scope: workspace, to see more" : "scope: workspace covers all"}.`,
	].filter(Boolean);
	return { ...sessionRows({ ...resp, sessions }, a.verbose), ...(notes.length ? { note: notes.join(" ") } : {}) };
}

const asyncSchema = z.boolean().optional().describe("Return at once and poll tenki_get_sandbox (default false).");

export const sandboxTools = [
	createSandbox,
	defineTool({
		name: "tenki_get_sandbox",
		title: "Get Sandbox",
		toolset: "core",
		kind: "read",
		description: "Get one sandbox's state and settings, optionally with its average CPU and memory use.",
		input: {
			session_id: sessionIdSchema,
			metrics_window_seconds: z.number().int().min(60).max(2_592_000).optional().describe("Also average CPU and memory over this many recent seconds."),
		},
		gates: { metrics_window_seconds: { replaces: "tenki_get_sandbox_metrics" } },
		async run(a, { client }) {
			const [resp, usage] = await Promise.all([
				client.control("GetSession", { sessionId: a.session_id }),
				a.metrics_window_seconds
					? client.control("GetSessionMetrics", { sessionId: a.session_id, window: seconds(a.metrics_window_seconds) }).then(
							(m) => ({ metrics: { cpu: m.cpu, memory: m.memory } }),
							(e: Error) => ({ metricsError: e.message }),
						)
					: {},
			]);
			return ok({ session: sessionDetail(resp.session ?? resp), ...usage });
		},
	}),
	listSandboxes,
	defineTool({
		name: "tenki_update_sandbox",
		title: "Update Sandbox",
		toolset: "core",
		kind: "destructive",
		description: "Change a sandbox's name, tags, lifetime or sticky flag. To add time to a running sandbox use additional_duration_seconds.",
		input: {
			session_id: sessionIdSchema,
			name: z.string().max(64).optional().describe("Display name."),
			tags: newTagsSchema,
			clear_tags: clearTagsSchema,
			sticky: z.boolean().optional().describe("true removes the lifetime cap; false restores it (set max_duration_seconds with it)."),
			max_duration_seconds: z.number().int().positive().optional().describe("New lifetime cap. Refused on a sticky sandbox unless sticky is also given."),
			additional_duration_seconds: z.number().int().positive().optional().describe("Extend the current lifetime by this much. The workspace limit can cut it short: check timeoutAt."),
		},
		gates: { clear_tags: { unlisted: true }, additional_duration_seconds: { replaces: "tenki_extend_sandbox" } },
		async run(a, { client }) {
			const patch = compact({ name: a.name, ...tagsPatch(a.tags, a.clear_tags), sticky: a.sticky, maxDuration: seconds(a.max_duration_seconds) });
			atLeastOne("tenki_update_sandbox", { ...patch, extend: a.additional_duration_seconds });
			if (a.additional_duration_seconds && (a.max_duration_seconds || a.sticky !== undefined)) {
				throw new Error("tenki_update_sandbox: additional_duration_seconds cannot be combined with max_duration_seconds or sticky — both set the lifetime.");
			}
			// The API takes a cap only with an explicit sticky value. Sending false for a sticky sandbox would silently
			// revoke that, so look first.
			if (patch.maxDuration && patch.sticky === undefined) {
				const current = await client.control("GetSession", { sessionId: a.session_id });
				if ((current.session ?? current)?.sticky === true) {
					throw new Error("tenki_update_sandbox: this sandbox is sticky, so max_duration_seconds would revoke that — pass sticky: false to apply the cap, or sticky: true to keep it uncapped.");
				}
				patch.sticky = false;
			}
			let resp: Record<string, any> = {};
			if (Object.keys(patch).length) resp = await client.control("UpdateSession", { sessionId: a.session_id, ...patch });
			if (a.additional_duration_seconds) {
				const extended = await client
					.control("ExtendSession", { sessionId: a.session_id, additionalDuration: seconds(a.additional_duration_seconds) })
					.catch((e) => {
						throw afterPartialUpdate(e, Object.keys(patch).length > 0, "The other changes were applied; only the extension failed.");
					});
				resp = { ...resp, session: extended.session ?? resp.session };
			}
			return ok(sessionAck(resp));
		},
	}),
	defineTool({
		name: "tenki_pause_sandbox",
		title: "Pause Sandbox",
		toolset: "core",
		kind: "destructive",
		description: "Save a sandbox's memory and disk and stop it, which stops compute billing. tenki_resume_sandbox continues it where it was.",
		input: { session_id: sessionIdSchema, async: asyncSchema },
		async run(a, { client }) {
			client.forgetCredential(a.session_id);
			return ok(sessionAck(await client.control("PauseSession", { sessionId: a.session_id, ...(a.async ? { async: true } : {}) })));
		},
	}),
	defineTool({
		name: "tenki_resume_sandbox",
		title: "Resume Sandbox",
		toolset: "core",
		kind: "additive",
		description: "Resume a paused sandbox. If a resume is already in progress this waits for it.",
		input: { session_id: sessionIdSchema, async: asyncSchema },
		async run(a, { client, signal }) {
			client.forgetCredential(a.session_id);
			try {
				return ok(sessionAck(await client.control("ResumeSession", { sessionId: a.session_id, ...(a.async ? { async: true } : {}) }, undefined, signal)));
			} catch (e) {
				// Our deadline ends the wait, not the resume, which runs detached on the server.
				if (!a.async && e instanceof Error && isClientAbort(e)) {
					throw new Error(`${e.message} The sandbox may still be resuming; check tenki_get_sandbox, or call tenki_resume_sandbox again (it joins the resume in progress).`);
				}
				throw e;
			}
		},
	}),
	defineTool({
		name: "tenki_fork_sandbox",
		title: "Fork Sandbox",
		toolset: "core",
		kind: "additive",
		description: "Start copies of a running sandbox that continue from its current memory and disk while the original keeps running. Leaves a snapshot that counts as storage until deleted. Not possible while volumes are attached.",
		input: {
			session_id: sessionIdSchema,
			count: z.number().int().min(1).max(2147483647).optional().describe("Default 1; the workspace limits it (usually 10)."),
			name_prefix: z.string().max(64).optional().describe("Copies are named <name_prefix>-1, -2, …"),
			wait: z.boolean().optional().describe("Return only once every copy is running (default false)."),
		},
		async run(a, { client, signal }) {
			try {
				// A dropped request makes the API terminate the children it could not return.
				const body = compact({ sessionId: a.session_id, count: a.count, namePrefix: filled(a.name_prefix), wait: a.wait || undefined });
				return ok(sessionRows(await client.control("ForkSession", body, undefined, signal)));
			} catch (e) {
				throw forkFailure(e);
			}
		},
	}),
	defineTool({
		name: "tenki_terminate_sandbox",
		title: "Terminate Sandbox",
		toolset: "core",
		kind: "destructive",
		description: "Destroy one or more sandboxes and their files. Pass session_id, or session_ids for several.",
		input: {
			session_id: sessionIdSchema.optional(),
			session_ids: z.array(sessionIdSchema).min(1).max(100).optional().describe("Several sandbox ids."),
		},
		gates: { session_ids: { replaces: "tenki_terminate_sandboxes" } },
		async run(a, { client }) {
			if ((a.session_id === undefined) === (a.session_ids === undefined)) throw new Error("tenki_terminate_sandbox: pass exactly one of session_id or session_ids. Nothing was terminated.");
			for (const id of a.session_ids ?? [a.session_id!]) client.forgetCredential(id);
			if (a.session_id) return ok(sessionAck(await client.control("TerminateSession", { sessionId: a.session_id })));
			const { sessions, failures } = await client.control("TerminateSessions", { sessionIds: a.session_ids });
			return ok({ sessions: (sessions ?? []).map((s: Record<string, unknown>) => compact({ id: s.id, name: s.name, state: s.state })), ...(filled(failures) ? { failures } : {}) });
		},
	}),
	defineTool({
		name: "tenki_report_sandbox_activity",
		title: "Report Sandbox Activity",
		toolset: "admin",
		kind: "additive",
		description: "Reset a sandbox's idle timer so it is not paused as idle.",
		input: { session_id: sessionIdSchema },
		run: async (a, { client }) => ok(await client.control("ReportSessionActivity", { sessionId: a.session_id })),
	}),

	// Superseded by an argument of the tools above.
	defineTool({
		name: "tenki_get_sandbox_metrics",
		title: "Get Sandbox Metrics",
		toolset: "legacy",
		supersededBy: "tenki_get_sandbox",
		kind: "read",
		description: "Use tenki_get_sandbox with metrics_window_seconds.",
		input: { session_id: sessionIdSchema, window_seconds: z.number().int().min(60).max(2_592_000).optional() },
		run: async (a, { client }) => ok(await client.control("GetSessionMetrics", compact({ sessionId: a.session_id, window: seconds(a.window_seconds) }))),
	}),
	defineTool({
		name: "tenki_extend_sandbox",
		title: "Extend Sandbox Lifetime",
		toolset: "legacy",
		supersededBy: "tenki_update_sandbox",
		kind: "additive",
		description: "Use tenki_update_sandbox with additional_duration_seconds.",
		input: { session_id: sessionIdSchema, additional_duration_seconds: z.number().int().positive() },
		run: async (a, { client }) => ok(sessionAck(await client.control("ExtendSession", { sessionId: a.session_id, additionalDuration: seconds(a.additional_duration_seconds) }))),
	}),
	defineTool({
		name: "tenki_terminate_sandboxes",
		title: "Terminate Multiple Sandboxes",
		toolset: "legacy",
		supersededBy: "tenki_terminate_sandbox",
		kind: "destructive",
		description: "Use tenki_terminate_sandbox with session_ids.",
		input: { session_ids: z.array(sessionIdSchema).min(1).max(100) },
		run: async (a, { client }) => ok(await client.control("TerminateSessions", { sessionIds: a.session_ids })),
	}),
	defineTool({
		name: "tenki_list_workspace_sandboxes",
		title: "List Workspace Sandboxes",
		toolset: "legacy",
		supersededBy: "tenki_list_sandboxes",
		kind: "read",
		description: "Use tenki_list_sandboxes with scope workspace.",
		input: {
			...workspaceListArgs,
			include_terminated: z.boolean().optional(),
			state: z.enum(SESSION_STATES).optional(),
			tags: tagFilterSchema,
			sticky: z.boolean().optional().describe("Only sticky, or only non-sticky."),
			order: z.enum(["STATE_THEN_CREATED"]).optional(),
		},
		run: async (a, { client }) => ok(sessionRows(await listWorkspaceSandboxes(client, a))),
	}),
];

/** A failed fork that got as far as its snapshot attaches the partial ForkSessionResponse as an error detail. */
function forkFailure(e: unknown): unknown {
	const details = (e as { details?: unknown[] })?.details;
	const detail = details?.find((d) => (d as { type?: string })?.type === "tenki.sandbox.v1.ForkSessionResponse") as
		| { debug?: { snapshotId?: string; sessions?: { id?: string }[] } }
		| undefined;
	if (!(e instanceof Error)) return e;
	if (!detail && isClientAbort(e)) {
		e.message += " The fork may have left a snapshot (named after the prefix) and children behind; check tenki_list_snapshots and tenki_list_sandboxes.";
		return e;
	}
	if (!detail) return e;
	const snapshotId = detail.debug?.snapshotId;
	const children = (detail.debug?.sessions ?? []).map((s) => s.id).filter(Boolean);
	const created = snapshotId
		? `snapshot ${snapshotId}${children.length ? ` and child sandboxes ${children.join(", ")}` : ""}`
		: "a snapshot and possibly child sandboxes (check tenki_list_snapshots and tenki_list_sandboxes)";
	e.message += ` — the fork had already created ${created}; terminate or delete them if they are not needed.`;
	return e;
}
