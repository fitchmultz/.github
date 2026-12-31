# Shared Pi automation

## Overview

Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md). Assume zero human authorship or editing. Optimize for machine-verifiable invariants, zero undefined behavior, deterministic lifetimes, and minimal surface area.

Before writing new code, search the repository for existing functions that already do what you need, and call them instead of writing your own.

This repository owns reusable GitHub Actions for official Pi and Fitch Pi, daily compatibility reports, npm releases, the shared engineering baseline, and the Renovate preset. `fitchmultz-pi-automation` is private tooling, not an installable Pi extension. Node 26 Active LTS is the primary target; Node 24 is best-effort with zero dedicated CI and is never blocked from installing (`^24.24.0 || ^26.15.0`).

CI qualification runs on Apple Silicon macOS and Linux only (never add Windows or Intel macOS CI lanes). Public cross-platform Pi extensions include best-effort Windows (`win32`) support without CI or VM testing; private packages do not target Windows.

## Architecture and code map

Start with [fleet.json](fleet.json) for repository kind, platform overrides, npm ownership, and release requirements. Workflow names below are relative to `.github/workflows/`.

1. **Shared domain modules**: `scripts/fleet.mjs`, `scripts/validation.mjs`, `scripts/json-io.mjs`, `scripts/github-actions.mjs`, `scripts/npm-registry.mjs`, `scripts/process.mjs`, and `scripts/workspace.mjs`.
2. `resolve-hosts.yml` → `scripts/resolve-hosts.mjs`, `scripts/hosts.mjs` (installed host identity and selection), `scripts/official-installer.mjs` (official registry/GitHub installer resolution and cache), and `scripts/release-fetch.mjs`; `scripts/select-development-host.mjs` selects a resolved official host for local development. See `test/hosts*.test.mjs` and `test/select-development-host.test.mjs`.
3. `pi-compatibility.yml` → `scripts/resolve-matrix.mjs`, `scripts/checkout-fork-temp.sh`, `scripts/pack-fork.mjs`, `scripts/qualify.mjs`, `scripts/cli-probe.mjs`, and `scripts/observer/` select jobs, run optional static checks once, check out and pack the fork, prepare Pi, and run per-lane package checks and consumer installs, using `scripts/apt-install.sh`, `scripts/apt_wait_locks.py`, and `scripts/setup-linux-dns.sh` (wrapped by `.github/actions/setup-linux-dns/action.yml` for external callers). See `test/resolve-matrix*.test.mjs`, `test/pack-fork*.config.mjs`, and `test/qualify-cli.test.mjs`.
4. `pi-canary.yml` reuses compatibility checks and passes results to `scripts/report-canary.mjs`. See `test/reports*.test.mjs`.
5. `npm-release-bump.yml` → `scripts/npm-version.mjs` for version reconciliation and `scripts/npm-version-files.mjs` for staged metadata, changelog, and source comparisons, sharing `scripts/npm-package.mjs` and `scripts/npm-release-core.mjs`. `npm-release-coverage.yml` → `scripts/release-coverage.mjs` matches green PR receipts to the version commit's parent tree and pinned inputs (`test/release-coverage.test.mjs`). `npm-release.yml`, `npm-release-plan.yml`, `npm-release-prepare.yml`, and `npm-release-qualified.yml` coordinate `scripts/checkout-fork-temp.sh`, `scripts/npm-release.mjs`, `scripts/npm-registry-visibility.mjs`, `scripts/npm-release-evidence.mjs`, and `.github/actions/npm-publish/action.yml`. See `test/npm-version*.test.mjs`, `test/npm-release-*.test.mjs`, and `test/npm-release-workflows.config.mjs`.
6. `ci.yml` → `scripts/ci.mjs` determines which repositories to recheck for changes here. See `test/ci*.test.mjs` and `test/ci-*.config.mjs`.
7. `baseline.yml` → `scripts/resolve-node-version.mjs`, `scripts/check-baseline.mjs`, `scripts/workflow-architecture.mjs`, `scripts/workflow-pins.mjs`, `scripts/update-automation.mjs`, `scripts/check-quality.mjs`, `scripts/quality-compiler-sandbox.mjs`, `scripts/oxlint-ts-comments.mjs`, `scripts/install-baseline-tools.sh`, `tools/check-size.sh`, and `tools/check-waivers.mjs`. It works independently of `fleet.json`. See `test/check-baseline*.config.mjs`, `test/workflow-pins.test.mjs`, `test/baseline-tools.test.mjs`, and `test/check-quality*.config.mjs`.
8. Repository governance and ignore synchronization live in `.fitchhub/standards-record.json`, `.ignore`, and `.gitattributes`.

## Documentation map

- [README](README.md) for the workflow overview; [integration](docs/integration.md) for downstream setup and Dependabot.
- [Qualification](docs/qualification.md) for hosts, jobs, and canary evidence; [npm releases](docs/npm-releases.md) for publishing and recovery.
- [Development](docs/development.md) for local reproduction and CI scope; [quality record](docs/code-quality.md) for tooling and verification.

## Invariants and gotchas

- Change shared behavior here. Caller workflows, package manifests, lockfiles, `check:compat` or paired `check:static`/`check:runtime`, live release checks, and repository settings belong downstream. `pi-extensions.json` disables Renovate; it does not enable Dependabot.
- Reuse resolved host identities across jobs. Missing evidence cannot count as a pass. Only default-branch canary runs may retire removed repositories' trackers. Keep publication limited to configured packages via OIDC trusted publishing, and never overwrite published bytes.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). `scripts/check-quality.mjs` enforces strict TypeScript, type-aware Oxlint, and Oxfmt across maintained JS/TS, the Pi observer, and tests. No disable directives or compiler suppressions except [documented negative type tests](docs/code-quality.md#this-repository); standing waivers belong solely in `.fitchhub/standards-record.json`.
- Keep all five scripts in `test/fixtures/fork-pack/scripts/` frozen as verbatim unmodified upstream `fitchmultz/pi` snapshots ([README](test/fixtures/fork-pack/README.md)), with exact-file `linguist-vendored` exclusions synchronized across `.ignore`, `.gitattributes`, `tsconfig.json`, `.oxlintrc.json`, `.oxfmtrc.json`, and `scripts/check-quality.mjs`.
- Pin external actions to full commit SHAs, container images to `@sha256:` digests, and downloaded tools to verified checksums. First-party `fitchmultz/.github` reusable workflows may float at `@main` only for non-release checks with explicit read-only or empty effective permissions, no secrets, and no OIDC (never default permissions or waiver bypasses). Automatic-release callers pin all release-related `fitchmultz/.github` workflows, shared actions, and literal checkouts/refs to one identical reviewed lowercase 40-hex SHA via `scripts/update-automation.mjs` (unrelated read-only `baseline.yml` may still float); reusable workflows always check out `job.workflow_sha` (`npm-release-plan.yml` and `npm-release-bump.yml` accept no `automation-ref` input, and other `automation-ref` inputs assert exact equality with `job.workflow_sha`). See [shared workflow contract](docs/code-quality.md#shared-workflow-contract). Required checks must propagate failures to `automation`.
- Oxfmt also covers maintained JSON, YAML, and Markdown. npm owns the lockfile. `scripts/ci.mjs` skips fleet checks for documentation-only edits.

## Verification

- Run fast checks for the change locally: relevant `node --test` files (`*.test.mjs` for unit tests, `*.config.mjs` for toolchain tests, and `*.native.mjs` for installed Pi), `npm run check:size`, `npm run check:waivers`, `npm run check:quality`, and `node scripts/check-baseline.mjs` for the tracked baseline including composite actions and workflows. For docs only, run `npx --no-install oxfmt --check .` without live package or release runs.
- Inspect [Automation CI](.github/workflows/ci.yml) on the exact revision for the full suite, configuration checks, native CLI tests, and selected fleet lanes. Verify the scope decision and any skips. Run checks locally when CI does not cover them or local hardware is required; see [local reproduction](docs/development.md#local-checks).
