# Opute Host Agent: distribution

> **The Host Agent is developed in
> [wunderous/opute-host-agent](https://github.com/wunderous/opute-host-agent).**
> Start there for the quickstart, configuration, issues, pull requests and releases.

This repository holds:

- the npm launcher [`@opute/host-agent`](./npm/local-host-agent);
- the [www.opute.io](https://www.opute.io) documentation site (`site/`);
- the release pins (`release/`): each names a Rust release of
  `wunderous/opute-host-agent` and the SHA-256 of every file in it.

The Go implementation was retired after the Rust cutover (decision D60 in
`wunderous/opute-host-agent`). Its source is in this repository's history; its
v0.2.x releases stay published, and existing Go hosts upgrade from v0.2.4.

## What it is (and is not)

| | Host Agent | Opute Platform |
|---|---|---|
| Surface | Streamable HTTP MCP (`/mcp`) | Web UI + control plane (`platform.opute.io`) |
| Job | Execute typed tools against this host / cluster | Intent, authorization, durable orchestration |
| Auth | Bootstrap `MCP_AUTH_TOKEN` and/or OAuth access tokens | Platform sessions |
| Default bind | `127.0.0.1:3014` (one profile since 0.4.0) | n/a |

The Host Agent does **not** infer operations from prose and does **not** require
an LLM. Clients discover the revisioned capability catalog, validate arguments
against schemas, and call tools on the public contract.

## Requirements

- Linux, amd64 or arm64. WSL2 is untested; native Windows and macOS are unsupported.
- A canonical agent id: `OPUTE_REMOTE_AGENT_ID` (**required**).
- Incus for guest/VM work.
- For usable `/mcp` without an OAuth client: set `MCP_AUTH_TOKEN` and send
  `Authorization: Bearer …` from the MCP client.

`/health` is always open. `/mcp` rejects missing or invalid tokens.

## Quick start (standalone)

### Option A — the pinned release binary

```bash
make build   # fetches and verifies release/v$(VERSION).json → dist/opute-host-agent

export OPUTE_REMOTE_AGENT_ID="local-$(openssl rand -hex 8)"
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"   # recommended for authenticated /mcp

# Validate config without listening
./dist/opute-host-agent --check

# Serve (bare invocation defaults to serve --transport http)
./dist/opute-host-agent
```

Default endpoint: **`http://127.0.0.1:3014/mcp`**.

### Option B — npm launcher

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
export OPUTE_REMOTE_AGENT_ID="local-$(openssl rand -hex 8)"
npx -y @opute/host-agent start --background
npx -y @opute/host-agent url
```

With a systemd user session, `start --background` runs the agent as the user service
`opute-host-agent.service`, which outlives the terminal that started it; `loginctl enable-linger`
also starts it at boot. See the [npm README](npm/local-host-agent/README.md#running-in-the-background).

For a local binary during development:

```bash
OPUTE_REMOTE_AGENT_ID="local-$(openssl rand -hex 8)" \
MCP_AUTH_TOKEN="$(openssl rand -hex 32)" \
OPUTE_HOST_AGENT_BINARY="$PWD/dist/opute-host-agent" \
  npx -y @opute/host-agent start --background
```

### MCP client configuration

Cursor / Claude Desktop (`mcpServers`):

```json
{
  "mcpServers": {
    "opute-local": {
      "type": "http",
      "url": "http://127.0.0.1:3014/mcp",
      "headers": {
        "Authorization": "Bearer dev-token"
      }
    }
  }
}
```

VS Code-style (`servers`):

```json
{
  "servers": {
    "opute-local": {
      "type": "http",
      "url": "http://127.0.0.1:3014/mcp",
      "headers": {
        "Authorization": "Bearer dev-token"
      }
    }
  }
}
```

Omit the `headers` block only when the agent has no bootstrap token and the
client completes OAuth for this resource. A bare URL against a token-gated
agent returns **401**.

### Mutations

Mutations are **denied by default**. Each caller holds its own grant:

- the `MCP_AUTH_TOKEN` bearer mutates only when the agent starts with
  `--allow-mutations` (`./dist/opute-host-agent serve --transport http --allow-mutations`);
- an OAuth client listed in `OPUTE_OAUTH_CLIENTS` gets `read` (`id` or
  `id:read`) or `mutate` (`id:mutate`), and requests a token with that scope;
- an interactive OAuth client asks for scope `mutate`, and the operator
  approves it with `opute-host-agent oauth approve`.

A refused call names the grant that would admit it.

### Safe first calls

Prefer read-only discovery before mutating:

1. `tools/list` (or `get_capability_catalog`)
2. `get_host_info` / `detect_host_platform`
3. `list_vms` (Incus inventory)

Do not treat memorized tool names as authoritative — always use the live catalog.

## Serving

The agent has one profile: `127.0.0.1:3014` and read-only callers by
default. Override the address with `HOST_MCP_BIND_HOST` and `HOST_MCP_PORT`.

Other CLI entrypoints: `public-mcp`, `recipe`, `provider`, `help`, `--check`,
`--env-file`, repeatable `--env KEY=VALUE`. Precedence: CLI `--env` → process
environment → `--env-file` / `OPUTE_HOST_AGENT_ENV_FILE` (file only fills unset keys).

One process owns an instance at a time. The agent, `--check` and the in-process
`public-mcp`, `recipe` and `provider` commands lock `host-agent.lock` in the
instance root (`OPUTE_HOST_AGENT_INSTANCE_ROOT`), and in the state and SQLite
roots when they lie outside it. A second process on the same instance exits 1
with `host agent instance is already in use: <path> is locked by another
process`. Give each agent its own instance root.

### Multiple agents in one Cursor workspace

Set `OPUTE_MCP_PREFIX_TOOL_NAMES=true` (and `OPUTE_MCP_ALLOW_LEGACY_HANDSHAKE=true`
when needed) on each agent so tool names do not collide. `GET /health` then
includes `mcpToolNamePrefix`. Wire names become `{prefix}_{catalogName}`.
**Do not enable this on Platform-enrolled instances** — the control plane calls
unprefixed catalog names.

## Build and test

```bash
make build                 # fetch and verify the pinned release → dist/opute-host-agent
make standalone-smoke      # --check with a temporary state dir and HOME
make npm-test              # npm/local-host-agent tests
make check-site            # launcher canary on the pinned binary, then the generated site
```

## Releases

A release of this repository republishes a Rust release of
`wunderous/opute-host-agent`, unchanged:

1. Add `release/v<version>.json`: the source tag and commit, and the SHA-256 of
   every file. Bump the launcher (`npm/local-host-agent/package.json`,
   `server.json`) and `VERSION` in the Makefile.
2. `make check-site`, then merge.
3. Tag the merge commit `v<version>`. Publish fetches every pinned file,
   refuses any digest that differs, runs the launcher's read-only canary,
   publishes the GitHub release and the npm package, and runs the canary
   against the published package. A tag without a pin publishes nothing.

| Artifact | Role |
|----------|------|
| `host-agent-linux-x64.gz`, `host-agent-linux-x64` | Linux amd64 server binary |
| `host-agent-linux-arm64.gz` | Linux arm64 server binary |
| `opute-provider-k3s-linux-x64` | K3s provider |
| `opute-provider-cloudflare-linux-x64` | Cloudflare provider |
| `opute-provider-tailscale-linux-x64` | Tailscale provider |
| `SHA256SUMS`, `sbom.cdx.json`, `sbom.cdx.json.sha256` | Checksums and SBOM |

There is no Windows binary.

## Platform / dogfood install

Production remote hosts are onboarded through the Opute platform UI (**Connect
Remote Host**). The generated install script downloads the binary from the
**platform** artifact URL, writes `host-agent.env` (including
`OPUTE_REMOTE_AGENT_ID` and `MCP_AUTH_TOKEN`), and starts the systemd unit.

GitHub releases are for CI distribution and manual smoke testing — not the
primary production credential path.

Local platform-mode dogfood (sibling `opute/` with `bun run dev`):

```bash
# from opute/
bun scripts/dev-host-mcp.ts
```

Default shared bootstrap token in that stack is **`dev-token`** (`MCP_AUTH_TOKEN`).
`OPUTE_CPC_TOKEN` is **retired** and rejected.

## Cloudflare / public exposure

Dedicated tunnels and DNS are owned by the Cloudflare provider
(`opute-provider-cloudflare`). Required API credentials for tunnel/DNS
mutation:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_ZONE_ID`

Connector run tokens are minted by
`opute.capability.tunneling.ensure-host-tunnel` (write-only in MCP results).
Do **not** put long-lived secrets on CLI argv — process listings can expose them.

The public source repository owns this static site and publishes its OCI image
from GitHub-hosted CI. Private repository `wunderous/opute-site-deploy`
owns the deployment workflow, Kubernetes manifest, and Host Agent recipe. The
private runner calls the local Host Agent with the image pinned by digest; it
does not store Host Agent credentials in GitHub. The dedicated tunnel is
`opute-www-opute-io`. The recipe must not mutate
`platform.opute.io` / `mcp.opute.io`.

## Pointers

- The agent's source, specs and tests: [wunderous/opute-host-agent](https://github.com/wunderous/opute-host-agent)
- Agent-oriented notes: [`AGENTS.md`](AGENTS.md)
- Tunnel vs DDNS: [`docs/ddns-vs-cloudflare-tunnel.md`](docs/ddns-vs-cloudflare-tunnel.md)
- History: `docs/adr/`, `docs/rfc/`, `.agents/plans/` and `openspec/` describe
  the Go implementation and are kept as its record. `schemas/`, `contracts/`
  and `catalog-meta.json` are the Go agent's contract data.

## Schema export

When tool schemas change in the opute monorepo:

```bash
cd ../opute && bun scripts/export-host-agent-schemas.ts ../opute-host-agent/schemas
```

## Documentation site

Static docs for operators live under [site/public/docs](./site/public/docs).
The public repository builds and publishes the static-site image from
GitHub-hosted CI. Private repository
[wunderous/opute-site-deploy](https://github.com/wunderous/opute-site-deploy)
owns deployment workflow, manifest, and Host Agent recipe. The private
controller deploys an immutable image digest through the local Host Agent.
Content follows [Diátaxis](https://diataxis.fr/) (tutorials, how-to guides,
reference, explanation) and must track this README - not the other way around.
