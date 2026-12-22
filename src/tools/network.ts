import { z } from "zod";

import { compact, ok } from "../result.js";
import { defineTool } from "../tool.js";
import { uuidPattern, workspaceIdSchema, workspaceOf } from "./common.js";

/**
 * Named workspace egress policies (tenki-app #6069): reusable egress allowlists
 * that the create tool pins by name via `egress_policies`. A session keeps
 * the expansion it was created with; later edits or deletes do not change it.
 * Wire shape: SessionEgressPolicy { allowDomains, allowCidrs, interceptHttps,
 * httpRules[{ domains, methods, exact | prefix | regex }], allowedPorts } — the
 * path oneof members are plain fields on the rule.
 */

const POLICY_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/;

export const policyNameSchema = z
	.string()
	.regex(POLICY_NAME, "policy names: letters, digits, _ and -, starting with a letter or _, max 128");

const domainSchema = z.string().min(1).max(253);
const pathSchema = z.string().min(1).max(2048).regex(/^\//, "paths start with /");

export const httpRuleSchema = z
	.object({
		domains: z
			.array(domainSchema)
			.min(1)
			.max(256)
			.describe("Exact hosts, '*.example.com', or '*' for every allowed domain."),
		methods: z
			.array(z.string().min(1).max(32))
			.max(16)
			.optional()
			.describe("Omit to match every method."),
		path_exact: pathSchema.optional().describe("Escaped path without the query."),
		path_prefix: pathSchema.optional(),
		path_regex: z.string().min(1).max(1024).optional().describe("RE2, must match the whole escaped path."),
	})
	.strict()
	.refine((r) => [r.path_exact, r.path_prefix, r.path_regex].filter((p) => p !== undefined).length <= 1, {
		message: "set at most one of path_exact, path_prefix, path_regex",
	});

export type HttpRule = z.infer<typeof httpRuleSchema>;

export const httpRuleToWire = (r: HttpRule): Record<string, unknown> => ({
	domains: r.domains,
	...(r.methods?.length ? { methods: r.methods } : {}),
	...(r.path_exact !== undefined ? { exact: r.path_exact } : {}),
	...(r.path_prefix !== undefined ? { prefix: r.path_prefix } : {}),
	...(r.path_regex !== undefined ? { regex: r.path_regex } : {}),
});

export const allowDomainsSchema = z
	.array(domainSchema)
	.max(256)
	.describe("Allowed hosts: exact names or '*.example.com'.");
export const allowCidrsSchema = z
	.array(z.string().min(1).max(18))
	.max(64)
	.describe("Allowed IPv4 prefixes.");
export const interceptHttpsSchema = z
	.boolean()
	.describe(
		"Inspect HTTPS with the sandbox's managed CA; needs an allowed domain and limits egress to ports 80, 443 and the allowed ports.",
	);
export const httpRulesSchema = z
	.array(httpRuleSchema)
	.max(64)
	.describe("Method and path rules; need HTTPS interception. A request matching no rule gets 403.");
export const allowedPortsSchema = z
	.array(z.number().int().min(1).max(65535))
	.max(64)
	.describe(
		"Extra TCP ports to allowed destinations; need HTTPS interception and skip its inspection.",
	);

export interface EgressBody {
	allow_domains?: string[];
	allow_cidrs?: string[];
	intercept_https?: boolean;
	http_rules?: HttpRule[];
	allowed_ports?: number[];
}

/**
 * Map an egress body to SessionEgressPolicy JSON. `requireComplete` applies the
 * checks the API runs on a policy that stands alone; on create they are skipped
 * when named policies are pinned, because the API merges them first.
 */
export function egressBodyToWire(tool: string, b: EgressBody, requireComplete: boolean): Record<string, unknown> | undefined {
	const domains = b.allow_domains?.length ? b.allow_domains : undefined;
	const cidrs = b.allow_cidrs?.length ? b.allow_cidrs : undefined;
	const rules = b.http_rules?.length ? b.http_rules : undefined;
	const ports = b.allowed_ports?.length ? b.allowed_ports : undefined;
	if (requireComplete) {
		if (!domains && !cidrs && (b.intercept_https || rules || ports)) throw new Error(`${tool}: an egress policy must list at least one allowed domain or CIDR.`);
		if (b.intercept_https && !domains) throw new Error(`${tool}: intercept_https requires at least one allowed domain.`);
		if (rules && !b.intercept_https) throw new Error(`${tool}: http_rules require intercept_https: true (without interception HTTPS requests would bypass them).`);
		if (ports && !b.intercept_https) throw new Error(`${tool}: allowed_ports require intercept_https: true (without interception other ports already follow the domain and CIDR allowlist).`);
	}
	if (!domains && !cidrs && !b.intercept_https && !rules && !ports) return undefined;
	return {
		...(domains ? { allowDomains: domains } : {}),
		...(cidrs ? { allowCidrs: cidrs } : {}),
		...(b.intercept_https ? { interceptHttps: true } : {}),
		...(rules ? { httpRules: rules.map(httpRuleToWire) } : {}),
		...(ports ? { allowedPorts: ports } : {}),
	};
}

const policyRefSchema = z.string().min(1).describe("Policy id or name.");
const revisionSchema = z.number().int().min(1).max(4294967295).describe("Current revision, from tenki_get_egress_policy; a stale one is refused.");
const ruleArgs = {
	allow_domains: allowDomainsSchema.optional(),
	allow_cidrs: allowCidrsSchema.optional(),
	intercept_https: interceptHttpsSchema.optional(),
	http_rules: httpRulesSchema.optional(),
	allowed_ports: allowedPortsSchema.optional(),
};

function requiredEgress(tool: string, rules: EgressBody) {
	const egress = egressBodyToWire(tool, rules, true);
	if (!egress) throw new Error(`${tool}: an egress policy must list at least one allowed domain or CIDR.`);
	return egress;
}

export const networkTools = [
	defineTool({
		name: "tenki_create_egress_policy",
		title: "Create Egress Policy",
		toolset: "network",
		kind: "additive",
		description: "Save a named egress allowlist in the workspace, for new sandboxes to pin by name with egress_policies.",
		input: {
			name: policyNameSchema.refine((n) => !uuidPattern.test(n), "a policy name must not be a UUID").describe("Policy name."),
			...ruleArgs,
			workspace_id: workspaceIdSchema,
		},
		run: async ({ name, workspace_id, ...rules }, { client }) => {
			const egress = requiredEgress("tenki_create_egress_policy", rules);
			return ok(await client.control("CreateEgressPolicy", { ...(await workspaceOf(client, workspace_id)), name, egress }));
		},
	}),
	defineTool({
		name: "tenki_update_egress_policy",
		title: "Replace Egress Policy",
		toolset: "network",
		kind: "destructive",
		description: "Replace all rules of a saved egress policy; omitted fields are cleared. Existing sandboxes keep the rules they were created with.",
		input: { policy_id: policyRefSchema, expected_revision: revisionSchema, ...ruleArgs, workspace_id: workspaceIdSchema },
		run: async ({ policy_id, expected_revision, workspace_id, ...rules }, { client }) => {
			const egress = requiredEgress("tenki_update_egress_policy", rules);
			return ok(await client.control("UpdateEgressPolicy", { ...(await workspaceOf(client, workspace_id)), policyId: policy_id, expectedRevision: expected_revision, egress }));
		},
	}),
	defineTool({
		name: "tenki_get_egress_policy",
		title: "Get Egress Policy",
		toolset: "network",
		kind: "read",
		description: "Get one saved egress policy: its rules, current revision and how many live sandboxes pin it.",
		input: { policy_id: policyRefSchema, workspace_id: workspaceIdSchema },
		run: async (a, { client }) => ok(await client.control("GetEgressPolicy", { ...(await workspaceOf(client, a.workspace_id)), policyId: a.policy_id })),
	}),
	defineTool({
		name: "tenki_list_egress_policies",
		title: "List Egress Policies",
		toolset: "network",
		kind: "read",
		description: "List the workspace's saved egress policies by name.",
		input: {
			page_size: z.number().int().min(1).max(100).optional().describe("Rows per page."),
			cursor: z.string().optional().describe("nextCursor of the previous page."),
			workspace_id: workspaceIdSchema,
		},
		run: async (a, { client }) =>
			ok(await client.control("ListEgressPolicies", compact({ ...(await workspaceOf(client, a.workspace_id)), pageSize: a.page_size, cursor: a.cursor || undefined }))),
	}),
	defineTool({
		name: "tenki_delete_egress_policy",
		title: "Delete Egress Policy",
		toolset: "network",
		kind: "destructive",
		description: "Delete a saved egress policy. Sandboxes that already pinned it keep its rules.",
		input: { policy_id: policyRefSchema, expected_revision: revisionSchema, workspace_id: workspaceIdSchema },
		run: async (a, { client }) =>
			ok(await client.control("DeleteEgressPolicy", { ...(await workspaceOf(client, a.workspace_id)), policyId: a.policy_id, expectedRevision: a.expected_revision })),
	}),
];
