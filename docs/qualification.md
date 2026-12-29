# Qualification reference

[Back to the README](../README.md) · [Repository setup](integration.md) · [Local reproduction](development.md)

## Host resolution and isolation

By default, package PRs, fleet runs, canaries, and npm releases qualify **latest stable official Pi** and **latest maintained `fitchmultz/pi` `main`** (or an explicit full-SHA `fork-ref`; see [CI scope](development.md#ci-scope) for automation repo skips). `resolve-hosts.yml` (`resolveHostTargets`) freezes both identities once per workflow run and verifies the entire official Pi workspace cohort against GitHub release digests and `SHA256SUMS` before scheduling lanes, failing closed on partial publication.

The `host` input accepts `both` (default), `official` (no fork resolution or packaging) or `fork` (used by `fitchmultz/pi` reverse-dependency qualification with `repository: all` and `fork-source-artifact`, skipping official npm queries). Fork preparation does not block official lanes.

- **Official host:** Installed via `npm ci --ignore-scripts --omit=dev --include=optional` from the verified release lock.
- **Fitch Pi host:** Public compatibility and release preparation look up the same cache before installing dependencies, build and pack the host once per workflow, and share it across fork lanes with SHA-256/SHA-512 receipts. The key binds OS, architecture, Node, fork commit, the packing scripts and package manifest, lockfile, tracked catalog snapshot, and any supplied provider JSON. Private compatibility builds and packs the pinned fork locally in each fork lane without a shared package upload or cache lookup. On either path, the build hydrates from the pinned snapshot unless `fork-source-artifact` supplies native model data verified against the fork commit. Pass `fork-artifact` and the matching `fork-ref` to reuse an already prepared host from the same run.
- **Consumer & CLI probes:** Development checks link the selected host cohort via `--install-links=false` after source-lock validation and restore `package.json`/`package-lock.json` byte-for-byte before packing. Each lane also installs a fresh production Git checkout (plus packed tarball for npm packages), selects an inert observer model with empty profiles, compares registered/active tools, commands, and providers through the real Pi CLI, and validates shipped themes via `DefaultResourceLoader`.

## Package checks

The resolver reads each manifest at the exact commit being tested. When both `check:static` and `check:runtime` are present, one Node 26 job per repository runs `npm ci --ignore-scripts` and `npm run check:static` alongside fork preparation. Each host lane uses `qualify.mjs --runtime-only` to run `check:runtime` with the selected SDK instead of repeating static checks. Keep host-dependent builds and tests there. Without the pair, lanes validate the lockfile with `npm ci --dry-run --ignore-scripts` and run `check:compat`. Consumer probes run in either case.

Callers that have verified a documentation-only change can pass `docs-only: true` to `pi-compatibility.yml`. The `compatibility` check still requires the static job to pass. This mode requires both scripts, skips host resolution, fork packaging, and runtime lanes, and produces no release qualification receipt. The default is `false`.

## Platforms, runner setup, and lane matrix

[`fleet.json`](../fleet.json) is the source of truth for active repositories, host matrix overrides, contract timeouts and npm ownership. CI runs on Linux and Apple Silicon macOS. Public cross-platform extensions offer best-effort Windows support without Windows CI lanes.

- **Node/OS matrix:** [`fleetLanes`](../scripts/common.mjs) defaults to `ubuntu-latest` with both `official` and `fork` on Node 26. `os` changes the primary runner. `nodes` runs both hosts on each listed Node major. `extraPlatforms` adds both hosts on Node 26 for each additional runner. The `host` input filters the resulting lanes.
- **Platform scope:** `platforms: all` runs every configured runtime lane. `platforms: linux` omits macOS runtime lanes and fails if no qualification jobs remain. Automation CI PRs can use `fleet-pr` to keep primary macOS lanes such as `macuse` while dropping macOS `extraPlatforms` lanes. The default, `auto`, keeps all lanes for fleet runs and non-PR events, including main pushes, canary, and releases. A single-repository PR can omit macOS if its `darwinPaths` globs match none of the complete PR file list, including dotfiles and both names of renames. An absent path list, unavailable or incomplete file list, changed PR revision, or a package that would otherwise run no checks keeps macOS enabled.
- **Static runner:** `staticOs` overrides the primary runner for the static job only. For example, `macuse` runs static checks on `ubuntu-latest` and both runtime lanes on `macos-latest`.
- **Linux runner setup:** GitHub-hosted Linux lanes run `scripts/setup-linux-dns.sh` (`.github/actions/setup-linux-dns`, adding Cloudflare `1.1.1.1`/`1.0.0.1` and Quad9 `9.9.9.9` to `systemd-resolved`) with 5-minute `apt-get` timeouts and private `/var/tmp/pc-*` temp roots (macOS uses short `/tmp` roots for Unix sockets). Self-hosted isolated Linux VMs use the host proxy and the runner's read-only npm tarball cache instead of uploading npm caches to GitHub. `pi-agent-skills` installs D2, PMD, `uv`, `librsvg` and `jq` in the static job (or each unsplit compatibility lane). Cached D2 and PMD archives are digest-checked before extraction.
  The workflow's `scripts/apt-install.sh` waits for APT and dpkg locks, restores missing or empty Ubuntu sources only on GitHub-hosted runners using Canonical's archive and the Ubuntu signing key, installs against existing package lists first, and updates and retries only after a failed install, failing on any index error. An optional `automation-ref` override still pins the checkout used for qualification and release tooling without changing which revision provides the Linux installers.
- **Lint tools:** Linux static jobs and unsplit compatibility lanes put checksum-verified ShellCheck, actionlint, and Ruff on `PATH`. macOS jobs install missing ShellCheck and actionlint with Homebrew.
- **Command budgets:** The package contract defaults to 10 minutes. See `contractTimeoutMs` in [`fleet.json`](../fleet.json) for per-platform overrides and [`pi-compatibility.yml`](../.github/workflows/pi-compatibility.yml) for job timeouts and concurrency.
- **Evidence:** [`qualify.mjs`](../scripts/qualify.mjs) owns the temporary root from allocation through probe publication. It removes the root even if setup fails before a report exists. A probe copy failure preserves the root and records `preservedRoot` in `qualification.json`. A copy or cleanup failure fails the lane without replacing an earlier failure.

## Aggregate check and release canary

`compatibility` requires host resolution, static checks when selected, a prepared or built fork when fork lanes are selected, and every selected matrix lane to succeed. Ordinary private runs keep lane evidence in job logs without uploading artifacts. Published-package checks still upload evidence for canary reporting.

A green public single-package caller PR uploads [qualification evidence for release coverage](npm-releases.md#reuse-pr-qualification) as `qualification-receipt` only when it uses the fork's pinned catalog snapshot. Supplying `fork-source-artifact` or `fork-artifact` skips this receipt because the model data can differ at the same fork commit. The receipt lists only the lanes that passed, so a platform-scoped run cannot cover omitted release lanes. The canary retains separate static results for split packages and requires evidence from the same source before closing a tracker.

The daily `Pi release canary` checks fleet default branches and published npm packages against current Official and Fitch Pi, maintaining at most one GitHub issue per affected repository (closing it only when all required lanes pass with complete evidence, and retiring removed `fleet.json` trackers only when running on `fitchmultz/.github`'s default branch).

For a manual rerun, enter a fleet repository such as `fitchmultz/macuse` in the `repository` input. Only that repository is checked and its tracker updated. Leave the input blank to run the full fleet, just like the daily schedule.
