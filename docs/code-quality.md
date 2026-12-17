# Code quality

[Strict Oxlint and Oxfmt v6.0](https://fitchhub.com/standards/oxlint-oxfmt/v6.0.md) · [Adoption and CI evidence](https://github.com/fitchmultz/.github/pull/220) · [Local checks](development.md#local-checks)

## Ownership

- The [manifest](../package.json) and npm lock select the tools. Node 24 and 26 run the same automation; use the latest Node 24 declarations so checks cannot assume Node 26 APIs. Runtime scripts use Node built-ins and the checked-out inputs, not the quality toolchain.
- [Root TypeScript](../tsconfig.json) checks maintained JS, including hidden Actions tooling, release and qualification scripts, the lint plugin and all test support. [Oxlint](../.oxlintrc.json) applies the production profile outside `test/`. The Node test suites await registration and subtests, without a Promise allowlist. The [local plugin](../scripts/oxlint-ts-comments.mjs) also rejects compiler suppressions in JS and mixed-case directives missed by native TS lint.
- [Observer TypeScript](../scripts/observer/tsconfig.json) checks the extension against the official SDK, separately from the Node-only tools. Only this project skips dependency declarations: Pi AI 1.10.0 imports JSON without NodeNext attributes (TS1543); Google GenAI declarations require browser types absent in Node. Recheck those diagnostics with `npx --no-install tsc -p scripts/observer --skipLibCheck false` on SDK upgrades. No maintained declarations, standalone templates or generators require a separate build. Both CLIs exercise the copied observer during qualification.
- [Oxfmt](../.oxfmtrc.json) owns maintained sources, Markdown, JSON and Actions YAML. npm owns `package-lock.json`; `qualify.mjs` owns generated receipts and probe copies in `evidence/`. The [vendored fork scripts](../test/fixtures/fork-pack/README.md) stay byte-exact and are exercised by the real Git/npm packing test. Inline shell and Node workflow commands run through Actions; the static npm selector also runs in the CLI integration test.

## Evidence for [PR #220](https://github.com/fitchmultz/.github/pull/220/checks)

The base [4b1d0f3](https://github.com/fitchmultz/.github/commit/4b1d0f3) checked five entrypoints and helpers. The adoption tree has 49 tracked JS/TS paths: 22 production (20 root plus two observer), 22 Node tests and fixtures, and five upstream snapshots. Comparing Git paths with `tsc --showConfig`, `--listFilesOnly` and `oxlint --debug=files` under the [actual gate](../scripts/check-quality.mjs) accounted for all 44 maintained sources. Oxfmt checked those sources and 28 supporting files. No active quality exceptions or bulk suppressions.

The local gate passed on Apple Silicon with Node 26.15.1, npm 12.2.3, TypeScript 7.1.2, Oxlint and plugin API 1.98.0, tsrs 7.1.0-rc.5 and Oxfmt 0.83.0. Temporary probes with clean compiler and formatter runs produced typed floating-Promise errors for imported host resolution in a script and hidden action, SDK reload in the observer, and a nested Node subtest. The same run rejected a concise `void` in `forEach`, an uppercase TS opt-out and a whitespace-separated disable. Probes were removed.

[Automation CI](../.github/workflows/ci.yml) records the frozen install, Renovate and workflow validation, quality and plugin tests, Node 24/26 unit and native CLI tests, host resolution and the required Linux/macOS fleet results for the linked review. The final `automation` job checks each prerequisite including intentional fleet skips.
