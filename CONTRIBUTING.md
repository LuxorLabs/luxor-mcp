# Contributing to tenki-mcp

Thanks for your interest! This is the Model Context Protocol server for [Luxor Sandbox](https://luxor.ai).

## Development

```bash
git clone https://github.com/LuxorLabs/tenki-mcp.git && cd tenki-mcp
npm install
npm run build          # tsc → dist/
```

## Tests

There are two tiers:

- **Offline suites: no token, run in CI.** They start the server against a local stand-in for
  the API (`test/fake-api.mjs`) that records every request and runs commands in a real shell.

  ```bash
  npm test                           # everything offline; builds first
  node --test test/surface.test.mjs  # what tools/list offers in every mode, and what each tool does
  node --test test/exec.test.mjs     # command output, under every shell on this machine
  node --test test/http.test.mjs     # the hosted transport
  node scripts/parity-audit.mjs      # every API method has a tool
  ```

- **Live suites — need a real Luxor token.** These drive the actual MCP protocol against
  `api.luxor.ai`.

  ```bash
  TENKI_API_KEY=lx_... npm run test:all
  ```

CI (`.github/workflows/ci.yml`) runs build + parity + the offline suites on Node 22 and 24.
It requires **no secrets** — the live suites are local-only by design.

## Adding a tool

A tool is a `defineTool({...})` entry in `src/tools/<domain>.ts`: name, toolset, kind, description,
arguments and `run`. Read-only mode, toolsets, the denylist, annotations and validation follow from
that, so a tool never checks them itself. `test/surface.test.mjs` picks it up without changes and
holds it to the limits:

- Put it in `core` only if most tasks need it. The default list stays under 25 tools and 6,000 tokens.
- Prefer an argument on an existing tool over a new tool for the same object.
- Description under 250 characters, naming only tools that are listed whenever this one is.
- Every argument has a description. No secrets as arguments: mark one `unlisted` if it must be accepted.
- `kind: "read"` only if it changes nothing and costs nothing.

## Security

Please report vulnerabilities privately — see [SECURITY.md](SECURITY.md). Do not open a
public issue for security reports.
