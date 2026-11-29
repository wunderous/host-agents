.PHONY: build rust-release test standalone-smoke published-npm-canary published-npm-readonly-canary npm-test local-npm-readonly-canary check-site artifacts clean agent-work

BINARY=opute-host-agent
DIST=dist
VERSION ?= 0.5.8
# The Host Agent is built in wunderous/opute-host-agent; this repository publishes the release set
# pinned in release/v$(VERSION).json, unchanged. The Go agent was retired (D60); its v0.2.x releases
# stay published.
RUST_PIN=release/v$(VERSION).json

build: rust-release

rust-release:
	python3 scripts/fetch_rust_release.py $(RUST_PIN) $(DIST)

test: npm-test

npm-test:
	cd npm/local-host-agent && npm test

standalone-smoke: build
	OPUTE_REMOTE_AGENT_ID=test-host-agent OPUTE_STANDALONE_STATE_DIR="$$(mktemp -d)" HOME="$$(mktemp -d)" $(DIST)/$(BINARY) --check

published-npm-canary:
	cd npm/local-host-agent && PUBLISHED_NPM_VERSION=$(VERSION) npm run test:published-canary

published-npm-readonly-canary:
	cd npm/local-host-agent && PUBLISHED_NPM_VERSION=$(VERSION) npm run test:published-readonly-canary

local-npm-readonly-canary: rust-release
	mkdir -p $(DIST)/npm-package
	cd npm/local-host-agent && npm pack --pack-destination $(CURDIR)/$(DIST)/npm-package
	cd npm/local-host-agent && PUBLISHED_NPM_PACKAGE=$(CURDIR)/$(DIST)/npm-package/opute-host-agent-$(VERSION).tgz OPUTE_HOST_AGENT_BINARY=$(CURDIR)/$(DIST)/$(BINARY) RUN_PUBLISHED_READONLY_NPM_CANARY=true node --test published-readonly-canary.test.js

check-site: local-npm-readonly-canary
	node --test site/scripts/capture-catalog.test.mjs
	node site/scripts/capture-catalog.mjs
	bun run site/scripts/generate-docs.ts
	python3 scripts/check_site_release_boundary.py
	python3 scripts/check_site_release_parity.py
	python3 scripts/test_promote_site_release_catalog.py
	python3 scripts/test_promote_archived_site_release_catalog.py
	python3 scripts/test_validate_generated_site.py
	python3 scripts/test_check_generated_site_clean.py
	python3 scripts/validate-generated-site.py
	python3 scripts/check_generated_site_clean.py

# The pinned release set, verified against every digest in the pin.
artifacts: rust-release

clean:
	rm -rf $(DIST)

export-schemas:
	cd ../opute && bun scripts/export-host-agent-schemas.ts ../opute-host-agent/schemas

# The shared adapter lives in the TypeScript control-plane repo so both
# repositories use one Beads database and one metadata convention. The
# launcher is intentionally kept in the control-plane checkout; this repo
# does not carry a second copy of the coordination script.
# Example: make agent-work ARGS="status" or
#         make agent-work ARGS="start --title=... --touches=..."
AGENT_WORK_REPO_ROOT := $(abspath $(dir $(lastword $(MAKEFILE_LIST))))
OPUTE_ROOT := $(abspath $(AGENT_WORK_REPO_ROOT)/../opute)
BUN := $(OPUTE_BUN_PATH)
ifeq ($(strip $(BUN)),)
BUN := $(shell command -v bun 2>/dev/null)
endif
ifeq ($(strip $(BUN)),)
BUN := $(HOME)/.bun/bin/bun
endif

agent-work:
	OPUTE_BUN_PATH="$(BUN)" "$(OPUTE_ROOT)/scripts/agent-work" $(ARGS)
