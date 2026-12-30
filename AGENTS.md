# Shared Pi automation

## Overview

Follow the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md). Assume zero human authorship or editing. Optimize for machine-verifiable invariants, zero undefined behavior, deterministic lifetimes and minimal surface area.

This repository owns reusable GitHub Actions for official Pi and Fitch Pi, daily compatibility reports, npm releases and the Renovate preset. `fitchmultz-pi-automation` is private tooling, not an installable Pi extension. Use Node `^24.24.0` or `^26.15.0`.

CI qualification runs on Apple Silicon macOS and Linux only (never add Windows or Intel macOS CI lanes). Public cross-platform Pi extensions include best-effort Windows (`win32`) support without CI or VM testing; private packages do not target Windows.

## Architecture and code map

Start with [fleet.json](fleet.json) for repository kind, platform overrides, npm ownership and release requirements. Workflow names below are relative to `.github/workflows/`.

1. `resolve-hosts.yml` → `scripts/resolve-hosts.mjs` and `scripts/hosts.mjs` freeze official and fork versions, building on shared `scripts/common.mjs` and `scripts/release-fetch.mjs`; `scripts/select-development-host.mjs` selects a resolved official host for local development. See `test/hosts.test.mjs` and `test/select-development-host.test.mjs`.
2. `pi-compatibility.yml` → `scripts/resolve-matrix.mjs`, `scripts/checkout-fork-temp.sh`, `scripts/pack-fork.mjs`, `scripts/qualify.mjs`, `scripts/cli-probe.mjs` and `scripts/observer/` select jobs, run optional static checks once, check out and pack the fork, prepare Pi and run per-lane package checks and consumer installs, using `scripts/apt-install.sh` and `scripts/setup-linux-dns.sh` (wrapped by `.github/actions/setup-linux-dns/action.yml` for external callers). See `test/resolve-matrix.test.mjs`, `test/pack-fork.test.mjs` and `test/qualify-cli.test.mjs`.
3. `pi-canary.yml` reuses compatibility checks and passes results to `scripts/report-canary.mjs`. See `test/reports.test.mjs`.
4. `npm-release-bump.yml` → `scripts/npm-version.mjs` for version reconciliation and `scripts/npm-version-files.mjs` for the staged metadata, changelog and source comparisons, sharing `scripts/npm-package.mjs` and `scripts/npm-release-core.mjs`. `npm-release-coverage.yml` → `scripts/release-coverage.mjs` matches green PR receipts to the version commit’s parent tree and pinned inputs (`test/release-coverage.test.mjs`). `npm-release.yml`, `npm-release-plan.yml`, `npm-release-prepare.yml` and `npm-release-qualified.yml` coordinate `scripts/checkout-fork-temp.sh`, `scripts/npm-release.mjs`, `scripts/npm-release-evidence.mjs` and `.github/actions/npm-publish/action.yml`. See `test/npm-version*.test.mjs`, `test/npm-release.test.mjs` and `test/npm-release-workflows.config.mjs`.
5. `ci.yml` → `scripts/ci.mjs` determines which repositories to recheck for changes here. See `test/ci.test.mjs`.
6. `baseline.yml` → `scripts/check-baseline.mjs` installs pinned linters via `scripts/install-baseline-tools.sh` and shares Git inventory, `scripts/oxlint-ts-comments.mjs` and strict project checks with `scripts/check-quality.mjs`. It works independently of `fleet.json`. External callers reference reusable workflows at `@main`; each run checks out its own resolved `job.workflow_sha`. See `test/check-baseline.test.mjs`.

## Documentation map

- [README](README.md) for the workflow overview; [integration](docs/integration.md) for downstream setup and Dependabot.
- [Qualification](docs/qualification.md) for hosts, jobs and canary evidence; [npm releases](docs/npm-releases.md) for publishing and recovery.
- [Development](docs/development.md) for local reproduction and CI scope; [quality record](docs/code-quality.md) for tooling and verification.

## Invariants and gotchas

- Change shared behavior here. Caller workflows, package manifests, lockfiles, `check:compat` or paired `check:static`/`check:runtime`, live release checks and repository settings belong downstream. `pi-extensions.json` disables Renovate; it doesn't enable Dependabot.
- Reuse resolved host identities across jobs. Missing evidence cannot count as a pass. Only default-branch canary runs may retire removed repositories' trackers. Keep publication limited to configured packages and never overwrite published bytes.
- Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md). `scripts/check-quality.mjs` enforces strict TypeScript, type-aware Oxlint, and Oxfmt across maintained JS/TS, the Pi observer, and tests. No disable directives or compiler suppressions except [documented negative type tests](docs/code-quality.md#this-repository). Keep the [fork-packing fixture scripts](test/fixtures/fork-pack/README.md) frozen as documented (four unmodified upstream snapshots and the locally adapted `npm-command.mjs`).
- Pin third-party actions to full commit SHAs, container images to digests and downloaded tools to verified checksums. First-party reusable workflows in `fitchmultz/.github` are called at `@main` and check out their own resolved `job.workflow_sha`; `automation-ref` is an optional override. Required checks must propagate failures to `automation`.
- Oxfmt also covers maintained JSON, YAML and Markdown. npm owns the lockfile. `scripts/ci.mjs` skips fleet checks for documentation-only edits.

## Verification

- Run fast checks for the change locally: relevant `node --test` files, `npm run check:quality` for JS/TS, and `node scripts/check-baseline.mjs` for the tracked baseline including composite actions and workflows. For docs only, run `npx --no-install oxfmt --check .` without live package or release runs.
- Inspect [Automation CI](.github/workflows/ci.yml) on the exact revision for the full suite, configuration checks, native CLI tests and selected fleet lanes. Verify the scope decision and any skips. Run checks locally when CI does not cover them or local hardware is required; see [local reproduction](docs/development.md#local-checks).
