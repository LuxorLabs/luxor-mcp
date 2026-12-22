import { z } from "zod";

import { compact, filled, ok } from "../result.js";
import { defineTool } from "../tool.js";
import { atLeastOne, clearTagsSchema, envSchema, listArgs, listQuery, newTagsSchema, page, pageArgs, protoEnum, protoEnums, searchSchema, tagFilterSchema, tagsPatch, tagsSchema, workspaceIdSchema, workspaceOf } from "./common.js";

const templateIdSchema = z.string().min(1).describe("Template id.");
const buildIdSchema = z.string().min(1).describe("Template build id.");

/** Fields shared by create and update; the API nests sizing under `resources`. */
const specArgs = {
	base_image_id: z.string().optional().describe("Base image to build on."),
	setup_script: z.string().optional().describe("Shell script that provisions the image at build time."),
	start_cmd: z.string().optional().describe("Command to run when a sandbox boots."),
	cpu_cores: z.number().int().min(1).max(128).optional().describe("Default vCPUs of its sandboxes."),
	memory_mb: z
		.number()
		.int()
		.min(512)
		.max(524288)
		.refine((n) => n % 2 === 0, "memory_mb must be even")
		.optional()
		.describe("Default memory of its sandboxes, an even number."),
	disk_size_gb: z.number().int().min(5).max(100).optional().describe("Default disk of its sandboxes."),
	env_vars: envSchema,
	builder_spec: z
		.record(z.string(), z.unknown())
		.optional()
		.describe("Typed spec, needed to publish a named image, used instead of the fields above: {specVersion:'tenki.template.v1', base:{image:'sandbox'}, workdir:'/home/tenki', steps:[{run:{command}}], resources:{cpuCores,memoryMb,diskSizeGb}}."),
};
interface SpecArgs {
	base_image_id?: string;
	setup_script?: string;
	start_cmd?: string;
	cpu_cores?: number;
	memory_mb?: number;
	disk_size_gb?: number;
	env_vars?: Record<string, string>;
	builder_spec?: Record<string, unknown>;
}
const specToWire = (a: SpecArgs) =>
	compact({
		baseImageId: a.base_image_id,
		setupScript: a.setup_script,
		startCmd: a.start_cmd,
		resources: filled(compact({ cpuCores: a.cpu_cores, memoryMb: a.memory_mb, diskSizeGb: a.disk_size_gb })),
		envVars: filled(a.env_vars),
		builderSpec: a.builder_spec,
	});

export const templateTools = [
	defineTool({
		name: "tenki_create_template",
		title: "Create Template",
		toolset: "templates",
		kind: "additive",
		description: "Define a custom sandbox image. Pass either setup_script or builder_spec, then build it with tenki_build_template.",
		input: {
			name: z.string().min(1).max(64).describe("Display name."),
			...specArgs,
			tags: tagsSchema,
			parent_template_id: z.string().optional().describe("Derive from this template."),
			parent_image: z.string().optional().describe("Derive from this built image."),
			workspace_id: workspaceIdSchema,
		},
		run: async (a, { client }) =>
			ok(
				await client.control(
					"CreateTemplate",
					compact({ ...(await workspaceOf(client, a.workspace_id)), name: a.name, ...specToWire(a), baseImageId: filled(a.base_image_id), tags: filled(a.tags), parentTemplateId: filled(a.parent_template_id), parentImage: filled(a.parent_image) }),
				),
			),
	}),
	defineTool({
		name: "tenki_get_template",
		title: "Get Template",
		toolset: "templates",
		kind: "read",
		description: "Get one template's spec and current build.",
		input: { template_id: templateIdSchema },
		run: async (a, { client }) => ok(await client.control("GetTemplate", { templateId: a.template_id })),
	}),
	defineTool({
		name: "tenki_list_templates",
		title: "List Templates",
		toolset: "templates",
		kind: "read",
		description: "List the workspace's templates.",
		input: {
			search: searchSchema.describe("Match name or id."),
			states: z.array(z.enum(["READY", "BUILDING", "PENDING", "FAILED", "UNBUILT"])).max(16).optional().describe("State of the latest build."),
			tags: tagFilterSchema,
			sort_by: z.enum(["NAME", "CREATED_AT", "UPDATED_AT"]).optional().describe("Sort field."),
			...listArgs,
			workspace_id: workspaceIdSchema,
			...pageArgs,
		},
		run: async (a, { client }) =>
			ok(
				await client.control(
					"ListTemplates",
					compact({
						...(await workspaceOf(client, a.workspace_id)),
						tags: filled(a.tags),
						states: protoEnums("TEMPLATE_LIST_STATE", a.states),
						sortBy: a.sort_by && protoEnum("TEMPLATE_SORT_FIELD", a.sort_by),
						...listQuery(a),
						...page(a),
					}),
				),
			),
	}),
	defineTool({
		name: "tenki_update_template",
		title: "Update Template",
		toolset: "templates",
		kind: "destructive",
		description: "Change fields of a template; omitted ones stay as they are. Takes effect at the next build.",
		input: { template_id: templateIdSchema, name: z.string().optional().describe("Display name."), ...specArgs, tags: newTagsSchema, clear_tags: clearTagsSchema },
		gates: { clear_tags: { unlisted: true } },
		run: async (a, { client }) => {
			const patch = compact({ name: a.name, ...specToWire(a), ...tagsPatch(a.tags, a.clear_tags) });
			atLeastOne("tenki_update_template", patch);
			return ok(await client.control("UpdateTemplate", { templateId: a.template_id, ...patch }));
		},
	}),
	defineTool({
		name: "tenki_delete_template",
		title: "Delete Template",
		toolset: "templates",
		kind: "destructive",
		description: "Delete a template.",
		input: { template_id: templateIdSchema, force: z.boolean().optional().describe("Delete even if builds or other templates depend on it.") },
		run: async (a, { client }) => ok(await client.control("DeleteTemplate", compact({ templateId: a.template_id, force: a.force || undefined }))),
	}),
	defineTool({
		name: "tenki_build_template",
		title: "Build Template",
		toolset: "templates",
		// With image_name this publishes a new latest version, which changes what `workspace/name` boots.
		kind: "destructive",
		description: "Start building a template and return the build. Poll tenki_get_template_build until READY; a sandbox boots from its imageDigestRef.",
		input: {
			template_id: templateIdSchema,
			image_name: z
				.string()
				.regex(/^[a-z][a-z0-9-]{0,63}$/, "lowercase letters, digits and hyphens; must start with a letter; max 64 chars")
				.optional()
				.describe("Publish as this image name. Only for templates made with builder_spec."),
			publish_raw_image: z.boolean().optional().describe("Also publish the raw disk image."),
			build_env: z.record(z.string(), z.string()).optional().describe("Env for this build only."),
			build_secrets: z.record(z.string(), z.string()).optional(),
		},
		gates: { build_secrets: { unlisted: true } },
		run: async (a, { client }) =>
			ok(
				await client.control(
					"BuildTemplate",
					compact({ templateId: a.template_id, imageName: a.image_name, publishRawImage: a.publish_raw_image, buildSecrets: filled(a.build_secrets), buildEnv: filled(a.build_env) }),
				),
			),
	}),
	defineTool({
		name: "tenki_cancel_template_build",
		title: "Cancel Template Build",
		toolset: "templates",
		kind: "destructive",
		description: "Stop a template build that is in progress.",
		input: { build_id: buildIdSchema },
		run: async (a, { client }) => ok(await client.control("CancelTemplateBuild", { buildId: a.build_id })),
	}),
	defineTool({
		name: "tenki_get_template_build",
		title: "Get Template Build",
		toolset: "templates",
		kind: "read",
		description: "Get one template build's state, error and resulting imageDigestRef.",
		input: { build_id: buildIdSchema },
		run: async (a, { client }) => ok(await client.control("GetTemplateBuild", { buildId: a.build_id })),
	}),
	defineTool({
		name: "tenki_list_template_builds",
		title: "List Template Builds",
		toolset: "templates",
		kind: "read",
		description: "List a template's builds with the storage each image uses. Without active_only, a build with no deleteBlockedReason can be deleted.",
		input: { template_id: templateIdSchema, active_only: z.boolean().optional().describe("Only builds still in progress.") },
		gates: { active_only: { replaces: "tenki_list_active_template_builds" } },
		run: async (a, { client }) => ok(await client.control(a.active_only ? "ListActiveTemplateBuilds" : "ListTemplateBuilds", { templateId: a.template_id })),
	}),
	defineTool({
		name: "tenki_delete_template_build",
		title: "Delete Template Build",
		toolset: "templates",
		kind: "destructive",
		description: "Delete one build and its image to free storage, including the published version made from it. Refused while something still uses the image.",
		input: { build_id: buildIdSchema },
		run: async (a, { client }) => ok(await client.control("DeleteTemplateBuild", { buildId: a.build_id })),
	}),
	defineTool({
		name: "tenki_list_active_template_builds",
		title: "List Active Template Builds",
		toolset: "legacy",
		supersededBy: "tenki_list_template_builds",
		kind: "read",
		description: "Use tenki_list_template_builds with active_only.",
		input: { template_id: templateIdSchema },
		run: async (a, { client }) => ok(await client.control("ListActiveTemplateBuilds", { templateId: a.template_id })),
	}),
];
