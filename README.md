# Luxor MCP: `@luxorai/mcp`

**A [Model Context Protocol](https://modelcontextprotocol.io) server for [Luxor Sandbox](https://luxor.ai), part of Luxor Agent Cloud by Luxor AI.** Give any agent (Claude, Codex, Cursor) a disposable microVM it can create, run code in, read and write files, run git, and expose to the web. Sandboxes boot in ~2 seconds and are billed per second.

The agent writes code and Luxor runs it in isolation. (**Luxor Code Review** and Luxor's managed CI runners are separate products; this server currently exposes the Sandbox.)

The old `@tenkicloud/mcp` name keeps working and publishes the same code.

```
"Run this Python in a fresh sandbox and tell me what it prints."
        │
        ▼   luxor_run_code
   boots a microVM → runs it → returns stdout → tears it down
```

## Quickstart

```bash
export LUXOR_API_KEY=lx_your_key_here
npx -y @luxorai/mcp     # speaks MCP over stdio
```

Nothing to clone or build. The package installs the command `luxor-mcp` (and `tenki-mcp`, the same program).

### Use it in Claude Code

Connect to Luxor's hosted MCP service and sign in with your Luxor account:

```bash
claude mcp add --transport http luxor https://mcp.luxor.ai/mcp
claude mcp login luxor
```

Claude Code's `mcp add` command stores the server configuration; `mcp login` performs the one-time browser authorization and workspace selection.

Alternatively, run the MCP server locally with an API key:

```bash
claude mcp add luxor --env LUXOR_API_KEY=lx_your_key_here -- npx -y @luxorai/mcp
```

### Or install it as a Claude Code plugin

The repo doubles as a plugin marketplace. This prompts for your API key on install and stores it in your OS keychain, so there is no env var to manage:

```
/plugin marketplace add LuxorLabs/luxor-mcp
/plugin install luxor@luxor
```

If you added this marketplace before it was named `luxor`, your installs keep working as `luxor@tenki` and `tenki@tenki`. To switch to the new name, run `/plugin marketplace remove tenki` (this uninstalls its plugins and their saved API key), then add the marketplace again.

Tools are named `luxor_*`; the legacy `tenki` plugin keeps the old `tenki_*` names.

### Use it in Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "luxor": {
      "command": "npx",
      "args": ["-y", "@luxorai/mcp"],
      "env": { "LUXOR_API_KEY": "lx_your_key_here" }
    }
  }
}
```

### Use it in Cursor

Add the same block to `.cursor/mcp.json` (project) or `~/.cursor/mcp.json` (global):

```json
{
  "mcpServers": {
    "luxor": {
      "command": "npx",
      "args": ["-y", "@luxorai/mcp"],
      "env": { "LUXOR_API_KEY": "lx_your_key_here" }
    }
  }
}
```

### Use it in Codex

The OpenAI Codex CLI reads MCP servers from `~/.codex/config.toml`. Add:

```toml
[mcp_servers.luxor]
command = "npx"
args = ["-y", "@luxorai/mcp"]
env = { LUXOR_API_KEY = "lx_your_key_here" }
```

### Confirm it's working

After adding the server, **start a fresh session** so the client loads it, then ask your agent one of:

- _"Which Luxor workspace am I using?"_: confirms your credential was picked up.
- _"Run `print(2+2)` in a fresh Luxor sandbox."_: a full boot → run → teardown round-trip.

If the tools don't show up, restart the client so it re-reads its config.

No key yet? Start the server without one and ask the agent to check `luxor_auth_status`; it reports what to set and where. See [Auth](#auth).

### Run it from a clone instead

For development, or to run an unreleased change:

```bash
git clone https://github.com/LuxorLabs/luxor-mcp.git && cd luxor-mcp
npm install && npm run build
LUXOR_API_KEY=lx_your_key_here node dist/index.js
```

Substitute `node /absolute/path/to/luxor-mcp/dist/index.js` for the `npx` command in any of the configs above. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full development loop.

### Environment variables

| Variable                           | Default                                                            | Purpose                                                                                                                                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LUXOR_API_KEY`                    | -                                                                  | API key (`lx_…`, or `tk_…`). One of this or `LUXOR_AUTH_TOKEN` is required.                                                                                                                               |
| `LUXOR_AUTH_TOKEN`                 | -                                                                  | Session token (`ory_st_…` or cookie value). **Takes precedence over `LUXOR_API_KEY`** when both are set.                                                                                                  |
| `LUXOR_API_ENDPOINT`               | `https://api.luxor.ai` (the same API as `https://api.tenki.cloud`) | Control-plane base URL (`LUXOR_API_URL` is an alias).                                                                                                                                                     |
| `LUXOR_MCP_TOOLSETS`               | `core`                                                             | Comma-separated [toolsets](#tools) to list, or `all`.                                                                                                                                                     |
| `LUXOR_MCP_READONLY`               | off                                                                | `1` allows only read tools (no create/run/delete/spend).                                                                                                                                                  |
| `LUXOR_MCP_DISABLED_TOOLS`         | -                                                                  | Tool names to refuse, with the arguments and older tools that do the same job.                                                                                                                            |
| `LUXOR_MCP_AUDIT`                  | off                                                                | `1` logs each call's name, argument names, outcome, time and size to stderr, never values.                                                                                                                |
| `LUXOR_MCP_TOOL_PREFIX`            | `luxor`                                                            | `tenki` lists every tool under its old `tenki_*` name instead of `luxor_*` (the legacy `tenki` Claude Code plugin sets it). Descriptions and errors use the same names.                                   |
| `LUXOR_MCP_TRANSPORT`              | `stdio`                                                            | `http` serves Streamable HTTP instead (see below).                                                                                                                                                        |
| `PORT`                             | `3000`                                                             | HTTP transport port.                                                                                                                                                                                      |
| `LUXOR_MCP_HTTP_HOST`              | `127.0.0.1`                                                        | HTTP bind host; non-loopback requires `LUXOR_MCP_HTTP_TOKEN`.                                                                                                                                             |
| `LUXOR_MCP_HTTP_TOKEN`             | -                                                                  | Bearer token for the HTTP endpoint; optional on loopback, required on a non-loopback host.                                                                                                                |
| `LUXOR_MCP_PUBLIC_URL`             | -                                                                  | Public base URL for an OAuth-protected hosted server.                                                                                                                                                     |
| `LUXOR_MCP_OAUTH_ISSUER`           | -                                                                  | OAuth authorization-server issuer. Enables delegated OAuth HTTP mode.                                                                                                                                     |
| `LUXOR_MCP_OAUTH_RESOURCE`         | `<public URL>/mcp`                                                 | RFC 8707 resource identifier accepted in access-token audiences. A comma-separated list serves one resource per domain; metadata and the 401 `resource_metadata` follow the request host, else the first. |
| `LUXOR_MCP_OAUTH_SCOPE`            | `mcp`                                                              | Required delegated scope.                                                                                                                                                                                 |
| `LUXOR_MCP_RESOURCE_NAME`          | `Luxor MCP`                                                        | `resource_name` in the protected-resource metadata.                                                                                                                                                       |
| `LUXOR_MCP_IDENTITY_URL`           | -                                                                  | Internal Luxor Identity service endpoint used to exchange OAuth access tokens.                                                                                                                            |
| `LUXOR_MCP_IDENTITY_SERVICE_TOKEN` | -                                                                  | Service credential for the private Identity token-exchange RPC.                                                                                                                                           |

Every `LUXOR_*` variable above is still accepted under its `TENKI_*` name (for example `TENKI_API_KEY`, `TENKI_MCP_TRANSPORT`). All `LUXOR_*` credentials are read before any `TENKI_*` one. Keys start with `lx_`; `tk_…` keys are still accepted. `LUXOR_API_KEY` is only used when it starts with `lx_` or `tk_`; any other value is ignored.

## Tools

An agent sees **22 tools** by default (about 4,500 tokens of definitions). More are one setting away, grouped in toolsets:

| Toolset     | Tools                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`      | **Sandboxes** create · get · list · update · pause · resume · fork · terminate. **Run** exec · run_code. **Files** read_file · write_file · list_files. **Web** expose_port · list_preview_urls · delete_preview_url. **Snapshots** create · get · list · delete. **Account** whoami · get_workspace_usage |
| `files`     | stat_path · make_dir · move_path · remove_path · get_download_url                                                                                                                                                                                                                                                           |
| `git`       | git_clone · git_checkout · git_diff · git_log (any other git command works through `luxor_exec`)                                                                                                                                                                                                                            |
| `previews`  | open_preview · get/bind/unbind_preview_url · touch_preview · resolve_preview_token                                                                                                                                                                                                                                          |
| `snapshots` | update_snapshot · get_snapshot_download_url                                                                                                                                                                                                                                                                                 |
| `volumes`   | create · get · list · update · delete · attach · detach                                                                                                                                                                                                                                                                     |
| `templates` | create · get · list · update · delete · build · cancel_build · get_build · list_builds · delete_build                                                                                                                                                                                                                       |
| `network`   | create · get · list · update · delete an egress policy; also egress rules and a saved Tailscale connection on `luxor_create_sandbox`                                                                                                                                                                                        |
| `ssh`       | update_ssh_keys · issue_ssh_cert · list_ssh_gateways                                                                                                                                                                                                                                                                        |
| `admin`     | report_sandbox_activity · list_ci_runner_sizes · get/update_workspace_preview_domains                                                                                                                                                                                                                                       |

Pick toolsets with `LUXOR_MCP_TOOLSETS=core,git` (or `all`), or per connection on the HTTP server:

```bash
claude mcp add --transport http luxor "https://mcp.luxor.ai/mcp?toolsets=core,git"
claude mcp add --transport http luxor "https://mcp.luxor.ai/mcp?read_only=true"
```

A URL can only narrow what the server's operator allows. A misspelt toolset or `read_only` value is refused, so it never leaves a connection wider than you asked for.

**Upgrading from 0.4:** ten tools were removed because another one does their job (for example `tenki_extend_sandbox` is now `additional_duration_seconds` on `luxor_update_sandbox`). Calling one says what to use instead; the [CHANGELOG](CHANGELOG.md) has the list. Every other tool and argument of 0.4 still works by name, listed or not, unless you choose a toolset subset. `LUXOR_MCP_TOOLSETS=all` lists them, except `luxor_list_workspace_sandboxes` and `luxor_list_workspace_snapshots`, which are now `scope: workspace` on `luxor_list_sandboxes` and `luxor_list_snapshots`.

Tools are named `luxor_*`. Their old `tenki_*` names can still be called and still work in `LUXOR_MCP_DISABLED_TOOLS`, and `LUXOR_MCP_TOOL_PREFIX=tenki` lists them again. Update client-side permission rules or allowlists that match a tool by its exact name. Unknown arguments are refused with the closest valid name, before anything is sent. A CI [parity audit](scripts/parity-audit.mjs) checks that every tool-worthy public API method has a tool and that no tool calls a method the API no longer has. See the [CHANGELOG](CHANGELOG.md) for each release.

## Auth

Set one of `LUXOR_API_KEY` or `LUXOR_AUTH_TOKEN` (`TENKI_API_KEY` / `TENKI_AUTH_TOKEN` are still accepted). When both are set, the auth token wins. The header is chosen by token prefix: `lx_…` or `tk_…` → `Authorization: Bearer`, `ory_st_…` → `X-Session-Token`, otherwise a session cookie. Override the endpoint with `LUXOR_API_ENDPOINT` (default `https://api.luxor.ai`, the same API as `https://api.tenki.cloud`).

**Without a credential the server still starts**, registering only `luxor_auth_status`, so instead of an MCP client reporting an opaque "server failed to start", the agent can call that tool and get told what to set. With a credential set the tool is not listed, but can still be called by name. It reports the credential kind (API key vs session token), the endpoint, and whether a live identity probe succeeded, never the token itself. It reports status only; get a credential from the Luxor dashboard.

## Host it over HTTP

Besides stdio, the server speaks **Streamable HTTP** so it can be hosted for remote MCP clients:

```bash
LUXOR_MCP_TRANSPORT=http PORT=3000 LUXOR_API_KEY=… npx -y @luxorai/mcp
# → tenki-mcp running on http://127.0.0.1:3000/mcp (Streamable HTTP) [loopback only, no auth]
```

For a single-user deployment, HTTP mode can hold one shared `LUXOR_API_KEY` and therefore exposes a powerful capability. By default it:

- **binds to loopback (`127.0.0.1`) only**: set `LUXOR_MCP_HTTP_HOST=0.0.0.0` to expose it, but then
- it **requires a bearer token**: set `LUXOR_MCP_HTTP_TOKEN` and send `Authorization: Bearer <token>`. It **refuses to start** on a non-loopback host without one.
- **DNS-rebinding protection** is on (Host-header allowlist), so a malicious web page can't drive your local server.

```bash
# expose to a network safely:
LUXOR_MCP_TRANSPORT=http LUXOR_MCP_HTTP_HOST=0.0.0.0 PORT=3000 \
  LUXOR_MCP_HTTP_TOKEN=$(openssl rand -hex 32) LUXOR_API_KEY=… npx -y @luxorai/mcp
```

Point an HTTP-capable MCP client at `/mcp`. Static-key mode uses one shared `LUXOR_API_KEY` for all callers.

The HTTP server is stateless: each request carries its own credential, so clients survive a restart and any replica can answer any request. When a client disconnects or cancels, a running `luxor_exec` or `luxor_run_code` is stopped. (Cancel notifications only reach a call served by the same replica.) A hosted user can have 32 calls running at once.

Hosted multi-tenant deployments instead use Luxor Identity's OAuth facade. The MCP server publishes RFC 9728 protected-resource metadata and exchanges each caller's access token through the private Identity service. Identity owns Hydra, validates the requested audience and scope, and issues a short-lived API delegation bound to the user, client, and workspace selected on the Luxor consent page. `tenki-mcp` has no Hydra Admin access and does not hold the delegation-signing secret.

## How it works

Luxor's API is **ConnectRPC**: JSON over HTTP/1.1, not REST. Every control-plane call is `POST https://api.luxor.ai/tenki.sandbox.v1.SandboxService/{Method}` with a lowerCamelCase JSON body. Commands and file I/O run on a **separate data-plane endpoint** per sandbox, over one HTTP/2 connection, authenticated with a short-lived session certificate. This server owns both transports so the tools stay one-liners.

Command output: `luxor_exec` and `luxor_run_code` send the command and get its output and exit code back in one `Run` request, trimmed in the sandbox and compressed. Where HTTP/2 is not available, such as behind an HTTP proxy, they use `ExecuteCommand` and a file read instead. That happens only when the command certainly has not started, so a command never runs twice. If the connection drops halfway, you get an error that says the command may have run. Each stream is capped (32 KiB by default); past the cap you get its head and tail, and the path of the full output in the sandbox.

The wire details are ported from the live-verified [n8n community node](https://github.com/opencolin/n8n-nodes-tenki).

## Security

This server holds a Luxor API key and can run code + spend credits, so treat it as a capability. Full model + [CSA MCP Server Top-10](https://modelcontextprotocol-security.io/top10/server/) mapping in **[SECURITY.md](SECURITY.md)**. Quick controls:

- **Least privilege:** every tool carries a title and MCP annotations: `readOnlyHint` on reads, and `destructiveHint` on every tool that can overwrite, modify, interrupt or delete existing state (only tools that create, resume, extend, attach or keep alive without changing existing state are non-destructive). Run `LUXOR_MCP_READONLY=1` (or connect with `?read_only=true`) for an inspection-only server, choose [toolsets](#tools), or use `LUXOR_MCP_DISABLED_TOOLS=luxor_run_code,…` to drop specific tools.
- **HTTP transport** is loopback-only by default and requires a bearer token to expose to a network (see [Host it over HTTP](#host-it-over-http)).
- **Audit:** `LUXOR_MCP_AUDIT=1` logs each tool call's name, argument names and outcome to stderr. Luxor's own audit log keeps the start of each command, with recognizable secrets removed, and the names of its environment variables: pass secrets in `env`, not in `command`.
- **Untrusted output:** `luxor_run_code`/`luxor_exec`/`luxor_read_file` return output from untrusted code; clients should treat tool results as data, not instructions.

Report vulnerabilities via a private [security advisory](https://github.com/LuxorLabs/luxor-mcp/security/advisories/new), not a public issue.

## Related

- **Luxor Sandbox**, the platform: https://luxor.ai
- **n8n-nodes-tenki**, Luxor Sandbox as an n8n node: https://github.com/opencolin/n8n-nodes-tenki

## License

MIT
