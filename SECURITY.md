# Security

`tenki-mcp` gives an AI agent a capability: a disposable microVM it can create, run code in, and spend Luxor credits with. Treat the server and its credentials accordingly. This document is the threat model and the controls, mapped to the [CSA MCP Server Top 10](https://modelcontextprotocol-security.io/top10/server/).

## Reporting a vulnerability

Please **do not** open a public issue for security reports. Open a private [GitHub security advisory](https://github.com/LuxorLabs/luxor-mcp/security/advisories/new), or email **hello@luxor.tech**. We'll acknowledge within a few business days.

## Trust boundaries (read this first)

- **Credentials are capabilities.** Local and single-user modes authenticate with a `LUXOR_API_KEY` (or the legacy `TENKI_API_KEY`) or session token. Hosted OAuth mode exchanges each caller's token through Luxor Identity and receives only a short-lived, workspace-bound internal delegation to the Luxor API. Never commit credentials (`.env` is gitignored).
- **Sandbox output is untrusted.** `tenki_run_code` / `tenki_exec` / `tenki_read_file` return output produced by _untrusted, AI-generated code running in the sandbox_. That output flows back to the calling model as a tool result — a classic **indirect / output prompt-injection** vector. The microVM is the isolation boundary; the model should treat tool results as **data, not instructions**. (MCP clients are responsible for not executing instructions found in tool output.)
- **The HTTP endpoint is a capability.** In static-key HTTP mode, access to `/mcp` is equivalent to access to the configured key. Hosted mode requires a valid OAuth bearer on every request and uses it only for its own user, client, and workspace.

## Controls this server provides

### Least privilege (MCP-07 — the main lever)

Every tool has a human-readable **title** and MCP **annotations** so clients can surface/gate danger. Each tool declares one kind in `src/tools/`: `read` (`readOnlyHint`), `additive` (only creates or extends), or `destructive` (`destructiveHint`: can overwrite, modify, interrupt or delete, which includes `tenki_exec`, `tenki_write_file` and `tenki_get_upload_url`, whose signed PUT can replace a file). `test/surface.test.mjs` runs every tool against a stand-in API and fails if a `read` tool makes a request that changes anything.

What a connection can do is decided in one place, `src/exposure.ts`:

| Setting                                                 | Effect                                                                           |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `LUXOR_MCP_READONLY=1`, or `?read_only=true` on the URL | Only tools that read. Anything else is refused, not just hidden.                 |
| `LUXOR_MCP_TOOLSETS=core,git`, or `?toolsets=core,git`  | Only these groups of tools and arguments.                                        |
| `LUXOR_MCP_DISABLED_TOOLS=a,b,c`                        | Refuse the named tools, plus the arguments and older tools that do the same job. |

A URL can only narrow what the environment allows, and an unclear value is refused or read as the stricter option. Without `LUXOR_MCP_TOOLSETS`, tools outside `core` are not listed but can still be called by name, so clients built for 0.4 keep working. Set it when the list has to be the limit.

`tenki_exec` can do most of what the narrower tools do. Disabling `tenki_remove_path` alone does not stop a command from deleting a file.

Grant the smallest set that the use case needs.

### Transport security (MCP-05, MCP-10)

- **stdio** (default) has no network surface.
- **HTTP** (`LUXOR_MCP_TRANSPORT=http`) binds **loopback-only** by default, **requires a bearer token** to bind to a non-loopback host, has **DNS-rebinding protection**, and caps body size and running calls (32 per hosted user). It keeps no sessions: every request is authenticated on its own. For network exposure put it behind a **TLS-terminating proxy**. (Hardening details in the transport module, `src/http.ts`.)

### Secrets & audit (MCP-04, Observability)

- Static credentials are read from env and sent only as auth headers. Hosted OAuth tokens are sent only to the private Luxor Identity exchange endpoint and are never forwarded to the Luxor API; the API receives a short-lived signed delegation instead.
- `LUXOR_MCP_AUDIT=1` logs each tool call's **name, argument names, outcome, duration, size and an opaque caller id** to stderr (never values, content, or the token) for an operator audit trail. Unknown argument names are only counted, because the caller controls that text.
- Luxor's platform audit log records each command `tenki_exec` runs, but not the code given to `tenki_run_code`: the first 256 bytes of each argument, after removing text that looks like a secret, and the names (not values) of environment variables. A secret that looks like an ordinary word is not recognized, so pass secrets in `env`. When a command falls back to `ExecuteCommand`, its text is not recorded.

## CSA MCP Server Top-10 mapping

| #      | Risk                      | tenki-mcp posture                                                                                                                                                                                                                               |
| ------ | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP-01 | Prompt Injection          | validates every tool arg and refuses unknown ones pre-network; **sandbox output is untrusted** (treat tool results as data)                                                                                                                     |
| MCP-02 | Confused Deputy           | static mode requires its own HTTP bearer; hosted mode authenticates every request and binds the API delegation to the authorized user, client, and workspace; `READONLY`/denylist further bound the blast radius                                |
| MCP-03 | Tool Poisoning            | tool descriptions are static and authored (no dynamic/remote descriptions); verify the package via its npm provenance attestation (published from GitHub Actions, linking each release to its source commit) + MCP-registry namespace ownership |
| MCP-04 | Credential/Token Exposure | credentials are never logged/committed/echoed; hosted OAuth tokens go only to Luxor Identity and only short-lived internal delegations reach the API; `LUXOR_MCP_AUDIT` logs keys not values                                                    |
| MCP-05 | Insecure Configuration    | HTTP transport is loopback + token + DNS-rebinding-protected + DoS-capped by default                                                                                                                                                            |
| MCP-06 | Supply Chain              | 2 direct runtime deps (`@modelcontextprotocol/sdk`, `zod`) — ~91 transitive, nearly all via the MCP SDK; lockfile committed; released only from CI with npm provenance, Actions pinned to commit SHAs                                           |
| MCP-07 | Excessive Permissions     | tool annotations + `LUXOR_MCP_READONLY` / `?read_only=true` + `LUXOR_MCP_TOOLSETS` + `LUXOR_MCP_DISABLED_TOOLS`                                                                                                                                 |
| MCP-08 | Data Exfiltration         | microVM isolation; sandbox **outbound networking is on by default**: pass `allow_outbound: false`, or `egress_allow_domains` to allow only named hosts; the server itself stores/forwards nothing                                               |
| MCP-09 | Context Spoofing          | tool results are raw API/sandbox output surfaced as data, not merged into instructions                                                                                                                                                          |
| MCP-10 | Insecure Communication    | control plane is HTTPS; run the HTTP transport behind TLS for any non-loopback use                                                                                                                                                              |

## Cost / resource notes

`tenki_run_code` is cost-guarded (1 vCPU, 1 GB, 5-min idle timeout, and a lifetime of 10 minutes or `timeout_seconds` plus 2, whichever is longer) and self-terminates. `tenki_create_sandbox` and other create tools **spend real credits** — bound them with your **Luxor workspace limits**, `LUXOR_MCP_READONLY`/denylist, and `LUXOR_MCP_AUDIT` for visibility.
