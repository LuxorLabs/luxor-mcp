# Changelog

All notable changes to `@luxorai/mcp` (also published as `@tenkicloud/mcp`). This project follows semantic versioning.

## [0.6.0] - 2026-12-29

- **Renamed:** tools are now listed as `luxor_*` instead of `tenki_*`, for example `luxor_exec`. The old names can still be called and still work in `LUXOR_MCP_DISABLED_TOOLS`. If your client has permission rules or an allowlist with exact tool names, update them, or set `LUXOR_MCP_TOOL_PREFIX=tenki` to keep the old names. The legacy `tenki` Claude Code plugin sets it for you.
- Removed `tenki_get_upload_url`. The API never implemented it, so every call failed. For a small binary file, write it as base64 with `luxor_write_file` and decode it with `luxor_exec`; for a larger one use the CLI, `luxor sandbox write --data-file`.

## [0.5.1] - 2026-12-23

- Credentials and requests are never forwarded to another address when Identity, the API or a sandbox endpoint answers with a redirect. A 307 or 308 within the API, or from `http` to `https`, still works.
- If a login cannot be checked during a long call, the error says earlier steps may have taken effect, without internal details.
- `tenki_run_code` removes its sandbox even if the login cannot be checked for a moment when the run ends. A sandbox it cannot remove is paused and then deleted, normally within about an hour, instead of keeping its paused state.

## [0.5.0] - 2026-12-22

Ten tools that had become an argument of another one are gone; every other tool and argument of 0.4 still works by name. What changes is what is listed and what results look like.

**Smaller**

- 23 tools are listed by default instead of 82, for about 4,600 tokens of definitions instead of 23,300. `LUXOR_MCP_TOOLSETS` or `?toolsets=` on the server URL adds `files`, `git`, `previews`, `snapshots`, `volumes`, `templates`, `network`, `ssh`, `admin`, or `all`.
- `tenki_list_workspace_sandboxes` and `tenki_list_workspace_snapshots` are no longer listed: use `scope: workspace` on `tenki_list_sandboxes` and `tenki_list_snapshots`. They still work by name for now.
- Results are compact JSON without fields that repeat the request or only matter inside the platform. Lists return short rows; pass `verbose` for every field. `tenki_exec` and `tenki_run_code` no longer return `command`, `args`, `language` or `sessionId`.

**Removed**

Calling one of these returns what to use instead. Disabling one with `LUXOR_MCP_DISABLED_TOOLS` still disables the argument that replaced it.

| Removed                             | Use                                                       |
| ----------------------------------- | --------------------------------------------------------- |
| `tenki_get_sandbox_metrics`         | `tenki_get_sandbox` with `metrics_window_seconds`         |
| `tenki_extend_sandbox`              | `tenki_update_sandbox` with `additional_duration_seconds` |
| `tenki_terminate_sandboxes`         | `tenki_terminate_sandbox` with `session_ids`              |
| `tenki_create_preview_url`          | `tenki_expose_port` with `slug`                           |
| `tenki_list_exposed_ports`          | `tenki_list_preview_urls` with `session_id`               |
| `tenki_unexpose_port`               | `tenki_delete_preview_url`                                |
| `tenki_list_session_snapshots`      | `tenki_list_snapshots` with `session_id`                  |
| `tenki_list_dangling_snapshots`     | `tenki_list_snapshots` with `scope: dangling`             |
| `tenki_resize_volume`               | `tenki_update_volume` with `size_bytes`                   |
| `tenki_list_active_template_builds` | `tenki_list_template_builds` with `active_only`           |

**Faster**

- `tenki_exec` waits for one request instead of three or more. Output is compressed, so long output adds little.
- Commands and file calls share one connection per sandbox, opened while the sandbox starts.
- `tenki_run_code` no longer waits for its sandbox to be destroyed.

**Commands and output**

- `tenki_exec` accepts a shell command line in `command`, plus `cwd` and `env`.
- A command that runs into `timeout_seconds` returns `timedOut: true`, exit code 124 and the output so far.
- Long output keeps its head and tail, and says where the full output is.
- If the connection is lost halfway, the error says the command may have run. A command is never sent twice.
- Commands appear in Luxor's audit log, with recognizable secrets removed. Pass secrets in `env`.
- Output is captured from container images whose working directory is not `/home/tenki`, and no files are left behind there.

**Safer**

- Unknown arguments are refused before anything is sent, naming the closest valid one. They were ignored.
- `?read_only=true` makes one connection read-only. An unclear value of it, or of `LUXOR_MCP_READONLY`, never leaves the server writable: `LUXOR_MCP_READONLY=yes` used to.
- `LUXOR_MCP_DISABLED_TOOLS` also refuses the arguments and older tools that do a disabled tool's job.
- The audit log includes each call's outcome, duration, size and an opaque caller id.

**Hosted server**

- Stateless: clients survive restarts, any replica can answer, and abandoned connections no longer lock out new ones.
- Disconnecting or cancelling stops a running `tenki_exec` or `tenki_run_code`.
- A login that cannot be checked, because Identity is unavailable or refuses the server's own service token, returns 503, not a login prompt.
- Calls that run longer than their 60-second API credential continue with a fresh one.
- One user can have 32 calls running at once.

**Repository**

- The source moved to [LuxorLabs/luxor-mcp](https://github.com/LuxorLabs/luxor-mcp). Old links and the plugin marketplace address redirect there.

## [0.4.4] - 2026-11-17

- Environment variables now use the `LUXOR_` prefix (for example `LUXOR_API_KEY`). `LUXORAI_*` variables are no longer read; `TENKI_*` still works as a fallback. `LUXOR_API_KEY` is only used when it starts with `lx_` or `tk_`.

## [0.4.3] - 2026-11-16

- The 401 challenge and protected-resource metadata match the request host even when it carries an explicit default port (`:443`); malformed Host headers fall back to the first resource.
- Protected-resource metadata `resource_name` is now `Luxor MCP`, configurable with `LUXORAI_MCP_RESOURCE_NAME` (or `TENKI_MCP_RESOURCE_NAME`).

## [0.4.2] - 2026-11-16

- The Docker image builds and runs on Node 22.23.5, from the Node.js 2026-11-11 security release, pinned by digest.
- Dependency install scripts are blocked (`npm ci --ignore-scripts`, `strict-allow-scripts`).

## [0.4.1] - 2026-11-12

- Package page now shows Luxor names, install commands and links.

## [0.4.0] - 2026-11-10

- Read `LUXORAI_*` environment variables before their `TENKI_*` equivalents (credentials, endpoint, and every `TENKI_MCP_*` option). `TENKI_*` keeps working.
- Accept `lx_` API keys alongside `tk_`.
- `TENKI_MCP_OAUTH_RESOURCE` accepts a comma-separated list; protected-resource metadata returns the entry matching the request host.
- Add a `luxor-mcp` bin alias and a `luxor` Claude Code plugin. Prepare a gated dual publish as `@luxorai/mcp` (`io.github.LuxorLabs/luxor-mcp`, `ghcr.io/luxorlabs/luxor-mcp`).
- Remove `tenki_get_workspace_settings`, `tenki_update_workspace_settings`, `tenki_get_snapshot_retention_settings` and `tenki_update_snapshot_retention_settings`: their API methods were removed upstream and every call returned 404. Plan limits are visible through `tenki_get_workspace_usage`.
- Add `tenki_get_sandbox_metrics` (CPU/memory averages over a window) and `tenki_get_workspace_preview_domains` / `tenki_update_workspace_preview_domains` (wildcard preview domains).
- Fix `tenki_attach_volume` `read_only`, which the API silently ignored (wrong wire field name); the mount was always read-write.
- Fix `tenki_update_sandbox`: `max_duration_seconds` always failed (the API requires an explicit sticky value — sticky=false is now sent for you after checking the sandbox is not sticky; a sticky sandbox is refused without an explicit `sticky`); `tags: []` now clears tags; new `sticky` and `clear_tags` arguments; `idle_timeout_minutes` removed because the API cannot change it after creation.
- Fix `tenki_list_ssh_gateways`: `workspace_id` did nothing; the tool now takes `region` and/or `session_id`.
- `tenki_get_download_url` no longer requires `session_id` (the API ignores it).
- `tenki_list_preview_urls` filters by `session_id` on the server instead of on the fetched page.
- `tenki_create_sandbox`: explicit `allow_inbound: false` / `allow_outbound: false` are sent; new `sticky`, `volumes`, `ssh_authorized_keys`, `metadata`, `egress_allow_domains` / `egress_allow_cidrs`, `template_spec_id`, `setup_env`, `setup_secrets`, `secret_overrides`; the server-side ready wait is used; API `warnings` are returned; `memory_mb` must be even and `disk_size_gb` 5-100.
- New optional arguments: `async` on `tenki_pause_sandbox` and `tenki_create_snapshot`; `tags` / `clear_tags` on `tenki_update_snapshot` and `tenki_update_volume`, plus `clear_expires_at` on snapshots; `force` on `tenki_detach_volume`; `mode` on `tenki_make_dir`; `expires_at` on `tenki_expose_port` and `tenki_bind_preview_url`; `slug` lookup on `tenki_get_preview_url`; `requested_ttl_seconds` / `source_addresses` on `tenki_issue_ssh_cert`; `tags` / `sticky` filters on the sandbox lists.
- Tool descriptions now flag the API-deprecated methods behind `tenki_expose_port`, `tenki_unexpose_port`, `tenki_list_exposed_ports`, `tenki_list_workspace_sandboxes` and `tenki_list_workspace_snapshots`, and point to the replacements.
- `tenki_create_sandbox`: `cpu_cores` up to 128 and `memory_mb` up to 524288 (the API's new ceilings; your plan may cap lower); new `secret_files` (write a workspace secret or inline text to a guest path at boot), `secret_policies` (attach saved secret access policies that inject workspace secrets into matching outbound HTTPS requests) and `tailnet` (join the sandbox to a Tailscale tailnet with an auth key, where the workspace allows it). Template `cpu_cores` / `memory_mb` bounds raised to match.
- Server-side `search`, `states`, `sort_by` / `sort_desc` and `include_facets` on `tenki_list_workspace_sandboxes` (plus `order`), `tenki_list_volumes`, `tenki_list_templates` and `tenki_list_preview_urls`; preview-URL rows now include the bound sandbox's state and name.
- `tenki_issue_ssh_cert` documents the new `pinHostKey` flag (verify the gateway host certificate against `caPub`).
- Contradictory or empty updates are rejected before any call: `tags`+`clear_tags`, `expires_at`+`clear_expires_at`, an egress allowlist with `allow_outbound: false`, and update calls with nothing to change (sandbox, snapshot, volume, template).
- Add `tenki_list_template_builds` (every build of a template with per-image storage and whether it can be deleted) and `tenki_delete_template_build` (free a build's image and any published image version carrying it; refused while the image is still referenced, e.g. published, in use by a non-terminated sandbox, building or tagged).
- Add `tenki_create_egress_policy`, `tenki_get_egress_policy`, `tenki_list_egress_policies`, `tenki_update_egress_policy` and `tenki_delete_egress_policy` for named workspace egress policies.
- `tenki_create_sandbox`: new `egress_policies` (pin saved egress policies by name), `egress_intercept_https` (check each HTTPS request's host) and `egress_http_rules` (allow only matching HTTP methods and paths per host).
- Add `tenki_fork_sandbox` (start copies of a running sandbox from a fresh snapshot of its memory and disk) and `tenki_list_ci_runner_sizes` (the runs-on sizes Tenki CI can run for the workspace).
- `tenki_create_sandbox`: new `egress_allowed_ports` (extra TCP ports alongside HTTPS interception, also `allowed_ports` on the egress policy tools), `disable_tailnet` (skip the workspace's default Tailscale connection) and `tailnet.connection_id` / `connection_revision` (join with a Tailscale connection saved in the dashboard instead of an auth key).
- Descriptions now match the API: HTTPS interception limits public egress to ports 80/443; a volume still syncing back cannot be detached, even with `force`; expired snapshots cannot be booted from or updated, and pause snapshots cannot be booted from or have their expiry changed; another workspace's image with runtime secrets needs each one selected in `secret_overrides`; `tenki_pause_sandbox` returns once the checkpoint is saved on the host, and a tailnet-attached sandbox cannot be paused yet.
- A fork that fails partway names the snapshot and sandboxes it already created, and is never retried automatically. Create, fork and other non-repeatable calls refused by a workspace limit now fail at once instead of retrying.
- `tenki_resize_volume` and `tenki_detach_volume` descriptions now match the API: only a never-attached volume can be resized, and a forced detach loses unflushed writes.
- Update `@modelcontextprotocol/sdk` to 1.32.1 (fixes GHSA-6qxp-vccf-f47h: the OAuth client could send credentials to an authorization server chosen by the MCP server) and refresh transitive pins flagged by `npm audit`.
- `tenki_resume_sandbox` matches the API's new resume behavior (sandbox-engine v2.35.0): it waits until the sandbox is RUNNING with the 600s slow-operation budget instead of 30s, takes `async` to return once the resume is accepted, and a wait that times out says the sandbox may still be resuming. Calling it again joins a resume in progress.
- **Breaking:** `tenki_git` is replaced by `tenki_git_clone`, `tenki_git_checkout`, `tenki_git_diff` and `tenki_git_log`, so reads and writes are separate tools. Each takes typed arguments instead of an `operation` + `args` map, and checkout/diff/log take `directory` to target a repository cloned into a subdirectory (previously they always ran in `/home/tenki` and failed with "not a git repository"). Values git would parse as options (a leading `-`, e.g. `--output=<file>`) are refused, and output over 64 KiB is truncated with `totalBytes`.
- Every tool now has a human-readable `title` (MCP `Tool.title` and `annotations.title`).
- `destructiveHint` now marks every tool that can overwrite, modify, interrupt or delete existing state, not only deletes: `tenki_exec`, `tenki_write_file`, `tenki_move_path`, `tenki_git_checkout`, every `update` tool, `tenki_pause_sandbox`, `tenki_open_preview`, `tenki_bind_preview_url`, `tenki_resize_volume`, `tenki_cancel_template_build`, `tenki_build_template` (a build with `image_name` changes what `workspace/name` boots) and `tenki_get_upload_url`. Clients that prompt before destructive tools will now prompt for these. Only tools that only add, never change or remove what exists: create (sandboxes, forks, clones, snapshots, volumes, templates, egress policies, preview URLs, port exposures, directories, SSH certificates), resume, extend, attach a volume, keep-alive are non-destructive.
- `tenki_read_file` returns at most `max_bytes` (default 65536, up to 1 MiB) from `offset`, with `totalBytes`, and `truncated` + `nextOffset` when more remains. Cuts never split a UTF-8 character. Previously it returned the whole file.
- `tenki_open_preview`'s description now says what it returns (a viewer-token-gated, non-public URL; 7681 is the web terminal) and that reopening a port replaces its earlier URL, instead of steering callers away from it.
- Every tool parameter now has a description.

## [0.2.0] — 2026-08-21

- Remove standalone image management tools. Template images remain available through template builds and sandbox creation.
- Use `image` when creating a sandbox from a template image; removed image-reference arguments are now rejected.
- Cap `tenki_exec` / `tenki_run_code` inline output at 64 KB per stream (override with `max_output_bytes` on `tenki_exec`). Larger output returns a head+tail preview with `stdoutTruncated`/`stderrTruncated` set, and the full capture file is kept in the sandbox at the reported `stdoutPath`/`stderrPath`.
- Remove the project-scoped surface — the `tenki_list_project_sandboxes`/`_templates`/`_volumes`/`_snapshots` tools (their API methods no longer exist) and the `project_id` arguments (ignored by the API). Use the workspace-scoped equivalents.
- Document the template-image path end to end: `image_name` builds require a typed template (`builder_spec`), and `tenki_create_sandbox`'s `image` takes the ready build's `imageDigestRef`.

## [0.1.0] — 2026-08-03 — Initial release

Model Context Protocol server for Tenki Cloud — disposable microVM sandboxes for AI agents. Published as **`@tenkicloud/mcp`**, matching the `@tenkicloud/sandbox` SDK. Install with `npx -y @tenkicloud/mcp`; the command it provides is `tenki-mcp`.

### Tools

- **85 tools covering the full Tenki unary API**, enforced by a CI parity audit (`scripts/parity-audit.mjs` fails the build if any SandboxService / DataPlane / SSHGateway method lacks a tool): sandbox lifecycle, code execution (`tenki_exec`, `tenki_run_code`), files, git, ports and preview URLs, snapshots, volumes, templates, SSH, artifacts, and workspace administration.
- **`tenki_git`** validates `operation` as an enum of what the API actually supports (`clone`, `checkout`, `diff`, `log`) with per-operation arg keys documented; other git commands go through `tenki_exec`.
- **`tenki_exec` returns structured output**: it declares an `outputSchema` and returns `structuredContent` (`stdout`/`stderr`/`exitCode`/`ok`) alongside a human-readable rendering in which control characters, bidi overrides, and zero-width marks are escaped to visible `\xNN`/`\uNNNN` — sandbox output is untrusted.
- **`tenki_auth_status`** reports whether a usable credential is configured, which kind (`api_key`, `oauth_session_token`, or `session_cookie`), which env var it came from, the endpoint targeted, and whether a live identity probe succeeded — without ever returning the token. The server boots without a credential with this as the only registered tool, so a misconfigured client can ask what is wrong instead of seeing an opaque "server failed to start".
- Shared, described input schemas across modules: session ids (trimmed, non-empty), ports (1–65535), preview slugs (matching the server's own validation), and file paths (blank rejected client-side, otherwise sent verbatim — no silent trimming of legal POSIX filenames).

### Transports

- **stdio** (default) and **Streamable HTTP** (`TENKI_MCP_TRANSPORT=http PORT=3000`), built from a shared `createServer()` factory.
- The HTTP transport is hardened: loopback-only by default (`TENKI_MCP_HTTP_HOST` to expose), bearer auth via `TENKI_MCP_HTTP_TOKEN` (constant-time checked; required to bind a non-loopback host), DNS-rebinding protection via a Host-header allowlist, a 1 MiB request-body cap enforced on both the header and the streamed byte count, session count cap with idle reaping, and SIGTERM/SIGINT graceful shutdown.

### Security posture

- **Tool annotations on every tool** (`readOnlyHint`, `destructiveHint`, `openWorldHint`) so clients can surface or gate dangerous tools.
- **Least-privilege env controls:** `TENKI_MCP_READONLY=1` registers only read tools (plus `tenki_auth_status`); `TENKI_MCP_DISABLED_TOOLS=a,b` drops named tools; `TENKI_MCP_AUDIT=1` logs each tool call's name and arg keys — never values, content, or tokens — to stderr. Applied centrally via a registration guard covering both SDK registration APIs.
- **SECURITY.md** documents the threat model, trust boundaries (the key and endpoint are capabilities; sandbox output is untrusted), and a CSA MCP Server Top-10 mapping.
- Importing the package cannot execute the server or exit the host process: the package is bin-only.

### Network layer

- **Every request carries a timeout** with one shared deadline per call (retries and backoff draw from it): 30s for unary calls (`TENKI_MCP_TIMEOUT_MS`), 600s for RPCs that block on storage work — snapshot creation and pause (`TENKI_MCP_SLOW_TIMEOUT_MS`) — and command execution follows the command's own timeout plus a 30s margin.
- **Retry policy shaped by double-apply risk:** methods that must never run twice (creates, builds, publishes, resumes, extends, exec) never retry transient failures; reads and idempotent teardown retry `unavailable`, gateway-shaped 502/503/504, and transport-level failures, with rate limits retried for every method under jittered backoff honoring `Retry-After`. Read-shaped data-plane methods retry under the same rules.
- **Session-credential cache** with expiry-aware refresh, single-flight minting, and invalidate-and-retry-once on a stale certificate (`permission_denied` deliberately does not re-mint).

### Client

- Dependency-free ConnectRPC client for the control and data planes; runtime dependencies are only `@modelcontextprotocol/sdk` and `zod`. Node ≥ 22.
- Offline regression suites (security, transport input handling, exec output, network behavior — local stubs, zero external network) run in CI via `npm test`; live end-to-end suites in `test/run.mjs`.
