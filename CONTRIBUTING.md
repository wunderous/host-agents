# Contributing

Contributions to the Host Agent itself go to [wunderous/opute-host-agent](https://github.com/wunderous/opute-host-agent), where it is built in Rust. This repository holds the npm launcher, the documentation site and the release pins. Please open an issue before substantial changes.

Before opening a pull request:

- Run `make npm-test` and `make check-site`.
- Do not include credentials, tunnel tokens, hostnames, or user infrastructure state in fixtures or logs.
- For tool/schema changes, update the standalone catalog and documentation and add an end-to-end validation path.
- Preserve the boundary: standalone mode must not require Opute Platform, Bridge, onboarding tokens, or reverse tunnels.

Pull requests should explain the user-visible MCP contract change, security implications, cleanup behavior, and how the change was validated.
