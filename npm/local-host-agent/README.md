# @opute/host-agent

Downloads and launches the checksum-verified Opute host agent as a local
**Streamable HTTP** MCP server. Cursor, VS Code, and Claude Desktop snippets
below are copy/paste examples, not named-client certifications.

## Quick start

```bash
# Required canonical identity; keep the same value for this Host Agent
export OPUTE_REMOTE_AGENT_ID="local-$(openssl rand -hex 8)"
# Bearer token for authenticated /mcp calls
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"

npx -y @opute/host-agent start --background
npx -y @opute/host-agent url   # http://127.0.0.1:3014/mcp
npx -y @opute/host-agent status
npx -y @opute/host-agent stop
```

Point your MCP client at the printed URL (default port **3014**). When
`MCP_AUTH_TOKEN` is set, send it as a Bearer token:

```json
{
  "servers": {
    "oputeLocal": {
      "type": "http",
      "url": "http://127.0.0.1:3014/mcp",
      "headers": {
        "Authorization": "Bearer dev-token"
      }
    }
  }
}
```

stdio MCP transport is not supported.

Safe first-run sequence once the client is connected: `tools/list` → read-only
host/VM inspection tools (for example `get_host_info`, `list_vms`). The
`MCP_AUTH_TOKEN` bearer stays read-only unless the agent starts with
`--allow-mutations`; an OAuth client mutates only with the `mutate` scope.

Changes run inside the systemd user slice `opute-workload.slice`, and the
agent refuses them until that slice has resource limits. With
`--allow-mutations`, the launcher creates
`~/.config/systemd/user/opute-workload.slice` with the agent's default limits,
unless systemd already has one. You can edit it to lower the limits; the agent
refuses higher ones. Without a systemd user session the start is refused, and
the message shows the slice to create by hand.

## Commands

| Command | Description |
|---------|-------------|
| `start` | Start standalone Streamable HTTP (foreground by default) |
| `start --background` / `-d` | Run the agent as the systemd user service `opute-host-agent.service` and print the MCP URL; without a user session, a process that stops with this session (see below) |
| `start --allow-mutations` | Let the `MCP_AUTH_TOKEN` bearer run tools that change the host; creates the workload slice if it is missing |
| `setup` | Prepare this host once for VMs and images (see below); asks for your password through `sudo` |
| `stop` | Stop the background agent; removes its service and its settings file |
| `status` | JSON status (`running`, `healthy`, `url`, `launcherVersion`, `agentVersion`, `mode`, `startsAtBoot`) |
| `url` | Print the MCP URL |
| `version` / `--version` | Print the launcher and agent versions without starting the agent |

## Running in the background

With a systemd user session (a desktop or SSH login), `start --background`
runs the agent as the user service `opute-host-agent.service`, so it keeps
running when the terminal, login or app that started it ends. The launcher
writes:

- `~/.config/systemd/user/opute-host-agent.service`;
- `~/.config/opute/launcher/agent.env`, mode 0600, which holds the agent's
  identity, its token and its other settings, so a restart or a boot reuses
  them.

The service starts when you log in. To keep it running without a login and
start it at boot, let your user linger. The launcher never changes this for
you, and says so when you don't linger:

```bash
loginctl enable-linger
```

Running `start --background` again with the same settings changes nothing;
with other settings, or a newer launcher, it rewrites both files and restarts
the service. An agent an earlier launcher started as a process moves into the
service. `stop` removes both files. Without a user session (some containers,
WSL without systemd), the agent runs as a process that stops when the session
ends, as before.

## Preparing the host

VMs, containers and image builds need Incus and podman, and need you in
the `incus-admin` group. Run this once, as yourself, in a terminal:

```bash
npx -y @opute/host-agent setup
```

`sudo` asks for your password once. `setup` then:

- installs Incus from its pinned repository (its package carries the QEMU its
  VMs run on) and podman;
- adds you to `incus-admin`;
- lets the running agent use Incus at once, and restarts its service, so you
  need no logout or reboot.

It writes no sudoers file and leaves no other standing grant; after it, the
agent needs no root. Running it again is safe, and is what the agent's errors
name when Incus is missing or refuses the agent. Don't run it with `sudo`
yourself: it sets up the user who runs it.

## Environment

| Variable | Purpose |
|----------|---------|
| `HOST_MCP_PORT` | Listen port (default `3014`) |
| `HOST_MCP_BIND_HOST` | Bind host (default `127.0.0.1`) |
| `OPUTE_REMOTE_AGENT_ID` | Required explicit opaque canonical agent identity |
| `MCP_AUTH_TOKEN` | Bearer bootstrap token for `/mcp` |
| `OPUTE_HOST_AGENT_BINARY` | Use a local binary instead of downloading a release |
| `OPUTE_STANDALONE_STATE_DIR` | Local SQLite / operation journal directory |

The launcher deliberately strips most other `OPUTE_*` variables so a
Platform-enrolled shell cannot leak enrollment secrets into standalone.

For development, set `OPUTE_HOST_AGENT_BINARY` to a locally built binary
(`make build` → `dist/opute-host-agent`). Released packages download the
matching versioned artifact and verify it against the release `SHA256SUMS`
manifest.

## Platform support

Linux x64 and arm64 only. Native Windows and macOS are not supported by the
Incus provider. On Windows, run the Linux binary inside WSL and point the
Windows MCP client at `http://127.0.0.1:3014/mcp` (enable WSL localhost
forwarding / portproxy as needed).
