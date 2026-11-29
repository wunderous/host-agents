# Repository Guidelines

Always-on index for the Host Agent's distribution repository. Domain procedures
live in `.agents/skills/`. Cursor/cloud entrypoints are symlinks to this file.

The Host Agent is built in Rust in
[wunderous/opute-host-agent](https://github.com/wunderous/opute-host-agent): its
specs (`openspec/specs/`), decisions and tests are the authority for agent
behavior. The Go agent was retired (decision D60); its source is in this
repository's history and its v0.2.x releases stay published. Do not reintroduce
Go source or a Go toolchain here.

## Project Structure & Module Organization

- `release/v<version>.json` pins a Rust release: the source tag and commit and
  the SHA-256 of every file. `scripts/fetch_rust_release.py` fetches and
  verifies it; Publish republishes it unchanged.
- `npm/local-host-agent/` is the release launcher `@opute/host-agent`.
- `site/` is the www.opute.io generator and its context.
- `docs/adr/`, `docs/rfc/`, `.agents/plans/`, `openspec/`, `schemas/`,
  `contracts/` and `catalog-meta.json` are the Go implementation's record.

## Public website and release parity

The Bun generator at `site/scripts/generate-docs.ts` owns rendered site output.
Consult `.agents/decisions/public-documentation-release-parity.json` before
changing package, tutorial, or catalog claims, and run `make check-site`.
Production site rollout remains owned by the private `opute-site-deploy`
repository and its typed controller.

## Build, Test, and Development Commands

```bash
make build                 # fetch and verify the pinned release → dist/opute-host-agent
make standalone-smoke      # --check with a temporary state dir and HOME
make npm-test              # test the npm launcher
make check-site            # launcher canary on the pinned binary, then the site
```

For local client work, connect an external MCP client to the Host Agent
endpoint. The binary is server-only; use `serve` (or the bare invocation)
when an external MCP client needs the Host Agent.

## Skills

| Skill | When to load |
|-------|-------------|
| **opute-host-agent-mcp** | Host Agent MCP use, including local direct access, tool discovery, recipes, and safe mutations. Public docs: https://www.opute.io/docs/ |
| **reflect** | Concluding non-trivial work, after debugging obscure bugs/quirks, or when leaving explanatory inline comments and elevating permanent invariants. |
| **inline-context-discipline** | Reading/authoring code comments, handling edge cases, workarounds, or wire/protocol boundaries. |
| **codex-wsl** | Configuring, diagnosing, or executing OpenAI Codex CLI in WSL or across the Windows-WSL boundary, Host Agent MCP integration, and headless execution. |
| Sibling **opute/.agents/skills/host-agent** | Control-plane enrollment, HTTP liveness/reconciliation, dogfood recovery |
| Sibling **opute/.agents/skills/agent-work-coordination** | Beads ledger — native Windows is authoritative |
| Sibling **opute/.agents/skills/shared-runtime-leases** | Shared WSL/Incus/dev-stack/production-roll ownership |
| Sibling **opute/.agents/skills/permanent-agentic-invariants** | Capture or supersede durable invariants |

## Coding Style & Naming Conventions

The launcher is Node (CommonJS, no dependencies), the site generator is Bun
TypeScript, and the checks are Python 3. Use `opute-host-agent` for the binary
and service name. Avoid product-specific routing, hidden provider discovery,
hard-coded credentials, and name-based ID guessing.

## Testing Guidelines

Launcher behavior is tested in `npm/local-host-agent/*.test.js` against the
pinned binary. Agent behavior is tested in `wunderous/opute-host-agent`.

## Commit & Pull Request Guidelines

Use concise conventional prefixes reflected in history, such as `feat:`,
`fix(host):`, and `docs:`. Pull requests should explain the behavior change,
list validation commands, call out configuration or schema changes, and include
terminal screenshots or recordings for significant client changes. Do not commit
generated `dist/` artifacts, secrets, or unrelated formatting changes.

## Architecture & Safety

Opute owns intent, authorization, and durable orchestration; the Host Agent
executes explicit typed host capabilities. Host MCP inventory tools
(`list_vms`, `list_clusters` / `list_kubernetes_clusters`) omit caller
`hostId` — identity is `OPUTE_REMOTE_AGENT_ID` or a wire prefix. Preserve
standalone isolation and fail-closed validation. Shared WSL services, listeners, Incus capacity, and
production-like rollouts may be used by other worktrees — load
`shared-runtime-leases` before restarting or mutating shared runtime
resources. Canonical new-resource profile is **2 vCPU / 2 GiB**.

For every plan, refactor, new capability, schema change, lifecycle change, or
agentic boundary change, capture the invariant delta before implementation.
Read the
[permanent invariant capture guide](../opute/.agents/guides/permanent-agentic-invariants.md).
