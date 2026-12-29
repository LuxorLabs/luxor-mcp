/**
 * Tools that are gone: what to call instead. Their names stay known so that a
 * denylist naming one still refuses the argument that took over its job
 * (`replaces` in a tool's gates).
 */
export const REMOVED_TOOLS: ReadonlyMap<string, { tool: string; how: string }> = new Map([
	["luxor_get_sandbox_metrics", { tool: "luxor_get_sandbox", how: "with metrics_window_seconds" }],
	["luxor_extend_sandbox", { tool: "luxor_update_sandbox", how: "with additional_duration_seconds" }],
	["luxor_terminate_sandboxes", { tool: "luxor_terminate_sandbox", how: "with session_ids" }],
	["luxor_create_preview_url", { tool: "luxor_expose_port", how: "with slug" }],
	["luxor_list_exposed_ports", { tool: "luxor_list_preview_urls", how: "with session_id" }],
	["luxor_unexpose_port", { tool: "luxor_delete_preview_url", how: "with the preview_url_id from luxor_list_preview_urls" }],
	["luxor_list_session_snapshots", { tool: "luxor_list_snapshots", how: "with session_id" }],
	["luxor_list_dangling_snapshots", { tool: "luxor_list_snapshots", how: "with scope: dangling" }],
	["luxor_resize_volume", { tool: "luxor_update_volume", how: "with size_bytes" }],
	["luxor_list_active_template_builds", { tool: "luxor_list_template_builds", how: "with active_only" }],
	["luxor_get_upload_url", { tool: "luxor_write_file", how: "with base64 content and decode it with luxor_exec, or upload with the CLI: luxor sandbox write --data-file" }],
]);
