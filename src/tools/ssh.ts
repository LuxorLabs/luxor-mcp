import { z } from "zod";

import { compact, filled, ok } from "../result.js";
import { defineTool } from "../tool.js";
import { seconds, sessionIdSchema } from "./common.js";

/** Certificates and gateways live on their own ConnectRPC service. */
const SSH_GATEWAY_SERVICE = "tenki.sandbox.v1.SSHGatewayClientService";

export const sshTools = [
	defineTool({
		name: "tenki_update_ssh_keys",
		title: "Set SSH Authorized Keys",
		toolset: "ssh",
		kind: "destructive",
		description: "Replace the SSH public keys that can log in to a sandbox.",
		input: { session_id: sessionIdSchema, public_keys: z.array(z.string().min(1)).min(1).describe("Full new set.") },
		run: async (a, { client }) => ok(await client.control("UpdateSSHAuthorizedKeys", { sessionId: a.session_id, sshAuthorizedKeys: a.public_keys })),
	}),
	defineTool({
		name: "tenki_issue_ssh_cert",
		title: "Issue SSH Certificate",
		toolset: "ssh",
		kind: "additive",
		description: "Sign a public key into a short-lived certificate for a sandbox. When pinHostKey is true, verify the gateway against the returned caPub instead of trusting it on first use.",
		input: {
			session_id: sessionIdSchema,
			public_key: z.string().min(32).max(8192).describe("OpenSSH format."),
			requested_ttl_seconds: z.number().int().positive().optional().describe("The server caps it."),
			source_addresses: z.array(z.string()).max(16).optional().describe("CIDRs the certificate works from."),
		},
		run: async (a, { client }) =>
			ok(
				await client.control(
					"IssueSandboxSSHCert",
					compact({ sessionId: a.session_id, publicKey: a.public_key, requestedTtl: seconds(a.requested_ttl_seconds), sourceAddresses: filled(a.source_addresses) }),
					SSH_GATEWAY_SERVICE,
				),
			),
	}),
	defineTool({
		name: "tenki_list_ssh_gateways",
		title: "List SSH Gateways",
		toolset: "ssh",
		kind: "read",
		description: "List active SSH gateways with their region and public endpoint.",
		input: { region: z.string().optional().describe("E.g. us or eu."), session_id: sessionIdSchema.optional().describe("Only gateways that reach this sandbox.") },
		run: async (a, { client }) => ok(await client.control("ListActiveSSHGateways", compact({ region: filled(a.region), sessionId: a.session_id }), SSH_GATEWAY_SERVICE)),
	}),
];
