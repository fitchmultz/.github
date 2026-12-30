# Code quality

[Agentic Engineering Baseline v1.5](https://fitchhub.com/standards/agent-baseline/v1.5.md) · [Strict Oxlint and Oxfmt v6.2](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md) · [Local checks](development.md#local-checks)

## Shared workflow contract

First-party callers use `fitchmultz/.github/.github/workflows/…@main` so fixes reach every caller without pin updates. When a run checks out automation, it uses the resolved `job.workflow_repository` and `job.workflow_sha`, not a second lookup of `main`. Workflows that expose `automation-ref` can instead reuse an already frozen revision. Third-party actions and external reusable workflows stay pinned to full commit SHAs.

[baseline.yml](../.github/workflows/baseline.yml) checks the caller’s tracked files independently of `fleet.json`. It requires the baseline link, installs locked npm and pnpm dependencies without lifecycle scripts, and runs these [shared checks](../scripts/check-baseline.mjs):

- **JS/TS:** Verify effective compiler options, root and program membership, and type-aware lint coverage. Use the caller’s lint and format configuration for tracked sources, including documented inline lint exceptions. The shared gate separately checks TypeScript suppression comments and rejects bulk suppressions. Only this repository bans every inline disable directive.
- **Shell and Actions:** ShellCheck scripts and Bash/sh composite steps, and run actionlint with ShellCheck on workflows. The shared check ignores actionlint 1.7.12’s [false positives for `job.workflow_sha` and `job.workflow_repository`](https://github.com/rhysd/actionlint/issues/757). Only `.github/workflows/npm-version.yml` and `.github/workflows/pi-canary.yml` with workflow-level `concurrency.queue: max`, no cancellation, and no job queue get the [queue workaround](https://github.com/rhysd/actionlint/issues/657).
- **Home Linux runners:** Jobs on `[self-hosted, Linux, home-linux-isolated]` can land on X64 or ARM64. Select curl/wget downloads and Docker platforms using `uname -m`, `arch`, `dpkg --print-architecture`, or `runner.arch` in the same step (including step-level `if: runner.arch == 'X64'`), or pin `X64` or `ARM64` in `runs-on`.
- **[Rust v2.2](https://fitchhub.com/standards/rust/v2.2.md) and [Python v1.4](https://fitchhub.com/standards/python/v1.4.md):** Run rustfmt and locked, all-target Clippy once per Cargo workspace with `CARGO_BUILD_WARNINGS=deny` for manifest lints. Run Ruff lint and format checks on tracked Python sources and stubs.

Callers own their full language profiles, Python type checks, Rust tests and feature matrices, [C23 v1.2](https://fitchhub.com/standards/c23/v1.2.md) builds, static analysis and sanitizers, and any platform, packaging, or runtime tests. The shared workflow does not compile C or replace those gates. See [runner admission and setup](integration.md#engineering-baseline).

## This repository

- The [manifest](../package.json) and lockfile select the tools. CI runs the automation on Node 26 with Node 24 declarations for the shared API floor. The [root project](../tsconfig.json) checks maintained JS, including tests and the lint plugin. Both projects require the [section 4.2 compiler settings](https://fitchhub.com/standards/oxlint-oxfmt/v6.2.md#42-compiler-settings), `erasableSyntaxOnly`, and explicit `ESNext.Disposable`. The [quality gate](../scripts/check-quality.mjs) rejects disabled strict-family checks.
- The [observer project](../scripts/observer/tsconfig.json) alone skips dependency declaration checks. With Pi 1.12.0, `npx --no-install tsc -p scripts/observer --skipLibCheck false` exits 2 in `@google/genai` 3.6.1 `dist/node/node.d.ts`: TS2552 for `RequestInfo` at lines 5860, 5869, and 10558 and `ErrorEvent` at 12364 and 12778, plus TS2304 for `HeadersInit` at 15867. These browser types are absent from the Node environment. Recheck on SDK upgrades and remove the override when clean. There are no maintained declarations; the gate rejects any added under `skipLibCheck`. Both Pi CLIs exercise the copied observer during qualification.
- [Oxlint](../.oxlintrc.json) uses the production and test profiles. Node tests await registration and subtests. The [local plugin](../scripts/oxlint-ts-comments.mjs) also checks JavaScript and mixed-case directives. Only `*.test-d.{ts,mts,cts}` and `*.spec-d.{ts,mts,cts}` may use `@ts-expect-error`, with at least ten characters of explanation. No disable directives, bulk suppressions, or active quality exceptions.
- [Oxfmt](../.oxfmtrc.json) owns maintained sources, Markdown, JSON, and Actions YAML. npm owns `package-lock.json`; `qualify.mjs` generates receipts and probe copies in `evidence/`. The [fork-packing fixture scripts](../test/fixtures/fork-pack/README.md) (four unmodified upstream snapshots and the locally adapted `npm-command.mjs`) stay ignored by Oxfmt and are exercised by the Git/npm packing test.

## Verification

The v1.5 migration on [base 85839ac](https://github.com/fitchmultz/.github/commit/85839acfbaf000886efd6f85c35b669ab03868e4) has 87 tracked paths. Of 51 JS/TS files, five are frozen fork-pack fixture scripts (four unmodified upstream snapshots plus the locally adapted `npm-command.mjs`). The gate compared Git inventory to `tsc --showConfig`, compiler file lists, and `oxlint --debug=files`: all 46 maintained sources were checked (21 production scripts and 23 tests and helpers in the root project, plus two production observer files). Oxfmt checked those 46 and 29 supporting files.

Local checks on Apple Silicon macOS: `npm ci --ignore-scripts`, `npm rebuild re2`, `npm run check:quality`, `node scripts/check-baseline.mjs`, `npm run check:renovate`, and `npm test` passed with Node 26.15.1, npm 12.2.3, TypeScript 7.1.2, Oxlint and plugin API 1.99.0, tsrs 7.1.0, and Oxfmt 0.84.0. [Automation CI](../.github/workflows/ci.yml) owns Node 26, native CLI tests, and the selected Linux and Apple Silicon macOS fleet lanes.

**Historical evidence:** [PR #220](https://github.com/fitchmultz/.github/pull/220/checks) records the original Oxlint adoption, not verification of this migration.
