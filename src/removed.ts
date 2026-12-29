/**
 * Tools that are gone: what to call instead. Their names stay known so that a
 * denylist naming one still refuses the argument that took over its job
 * (`replaces` in a tool's gates).
 */
export const REMOVED_TOOLS: ReadonlyMap<string, { tool: string; how: string }> = new Map([
	["tenki_get_sandbox_metrics", { tool: "tenki_get_sandbox", how: "with metrics_window_seconds" }],
	["tenki_extend_sandbox", { tool: "tenki_update_sandbox", how: "with additional_duration_seconds" }],
	["tenki_terminate_sandboxes", { tool: "tenki_terminate_sandbox", how: "with session_ids" }],
	["tenki_create_preview_url", { tool: "tenki_expose_port", how: "with slug" }],
	["tenki_list_exposed_ports", { tool: "tenki_list_preview_urls", how: "with session_id" }],
	["tenki_unexpose_port", { tool: "tenki_delete_preview_url", how: "with the preview_url_id from tenki_list_preview_urls" }],
	["tenki_list_session_snapshots", { tool: "tenki_list_snapshots", how: "with session_id" }],
	["tenki_list_dangling_snapshots", { tool: "tenki_list_snapshots", how: "with scope: dangling" }],
	["tenki_resize_volume", { tool: "tenki_update_volume", how: "with size_bytes" }],
	["tenki_list_active_template_builds", { tool: "tenki_list_template_builds", how: "with active_only" }],
	["tenki_get_upload_url", { tool: "tenki_write_file", how: "with base64 content and decode it with tenki_exec, or upload with the CLI: luxor sandbox write --data-file" }],
]);
