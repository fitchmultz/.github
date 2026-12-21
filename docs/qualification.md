# Qualification reference

[Back to the README](../README.md) · [Repository setup](integration.md) · [Local reproduction](development.md)

## Host resolution and isolation

Every package PR, fleet run, canary, and npm release qualifies **latest stable official Pi** and **latest maintained `fitchmultz/pi` `main`** (or an explicit full-SHA `fork-ref`; see [CI scope](development.md#ci-scope) for automation repo skips). `resolve-hosts.yml` (`resolveHostTargets`) freezes both identities once per workflow run and verifies the entire official Pi workspace cohort against GitHub release digests and `SHA256SUMS` before scheduling lanes, failing closed on partial publication.

The `host` input accepts `both` (default), `official` (no fork resolution or packaging) or `fork` (used by `fitchmultz/pi` reverse-dependency qualification with `repository: all` and `fork-source-artifact`, skipping official npm queries). Official lanes start alongside fork preparation. Only fork lanes wait for the packaged fork.

- **Official host:** Installed via `npm ci --ignore-scripts --omit=dev --include=optional` from the verified release lock.
- **Fitch Pi host:** Built once per workflow and packed via `produceArtifactSet(..., { build: false })` + `wireConsumer`, shared across all fork lanes with SHA-256/SHA-512 receipts. Pass `fork-artifact` and the matching `fork-ref` to reuse a prepared host from the same run. Otherwise compatibility and release preparation look up the same cache before installing dependencies. The key binds OS, architecture, Node, fork commit, automation revision, lockfile, tracked catalog snapshot and any supplied provider JSON. Cache misses hydrate from the fork's snapshot unless a native source artifact already supplied the data.
- **Consumer & CLI probes:** Development checks link the selected host cohort via `--install-links=false` after source-lock validation and restore `package.json`/`package-lock.json` byte-for-byte before packing. Each lane also installs a fresh production Git checkout (plus packed tarball for npm packages), selects an inert observer model with empty profiles, compares registered/active tools, commands, and providers through the real Pi CLI, and validates shipped themes via `DefaultResourceLoader`.

## Package checks

The resolver reads each manifest at the exact commit being tested. When both `check:static` and `check:runtime` are present, one Node 24 job per repository runs `npm ci --ignore-scripts` and `npm run check:static` alongside fork preparation (Linux, or macOS for macOS-only packages). Each host lane uses `qualify.mjs --runtime-only` to run `check:runtime` with the selected SDK instead of repeating static checks. Keep host-dependent builds and tests there. Without the pair, lanes validate the lockfile with `npm ci --dry-run --ignore-scripts` and run `check:compat`. Consumer probes run in either case.

## Platforms, runner setup, and lane matrix

CI qualification runs on Apple Silicon macOS and Linux across the active repositories in [`fleet.json`](../fleet.json) (both official and fork lanes per entry; public cross-platform extensions offer best-effort Windows support without Windows CI lanes):

- **Node/OS matrix:** Ordinary fleet entries run the diagonal pair (`official` on Node `24`, `fork` on Node `26`). Entries with `nodes: ["24", "26"]` (`pi-subagents`, `pi-apply-edits`, `macuse`, `pi-posthorse`, `pi-agent-browser-native`) test both hosts on both Node majors; `extraPlatforms: ["macos-latest"]` (`pi-subagents`, `pi-apply-edits`) adds macOS Node `26` lanes; `macuse` runs on `macos-latest`. In the Macuse caller, each host matrix runs one lane at a time so its native and static jobs can run alongside both hosts.
- **Linux runner setup:** GitHub-hosted Linux lanes run `scripts/setup-linux-dns.sh` (`.github/actions/setup-linux-dns`, adding Cloudflare `1.1.1.1`/`1.0.0.1` and Quad9 `9.9.9.9` to `systemd-resolved`) with 5-minute `apt-get` timeouts and private `/var/tmp/pc-*` temp roots (macOS uses short `/tmp` roots for Unix sockets). Self-hosted isolated Linux VMs skip `setup-linux-dns.sh` (using the host proxy) and set `vm.overcommit_memory=1` for Oxlint virtual arenas. Isolated Linux jobs use the runner's read-only npm tarball cache instead of uploading npm caches to GitHub. `pi-agent-skills` installs D2, PMD, `uv`, `librsvg` and `jq` in the static job (or each unsplit compatibility lane). Cached D2 and PMD archives are digest-checked before extraction.
  The workflow's `scripts/apt-install.sh` waits for APT and dpkg locks, restores missing or empty Ubuntu sources only on GitHub-hosted runners using Canonical's archive and the Ubuntu signing key, and fails on any index error before installing packages. `automation-ref` still pins the checkout used for qualification and release tooling without changing which revision provides the APT installer.
- **Command budgets:** Default contract watchdog is 10 minutes, overridden per repo/OS via `contractTimeoutMs` in `fleet.json` (20m–30m for `pi-posthorse`, `pi-apply-edits`, `pi-agent-browser-native`; 59m contract / 120m job for `pi-subagents`). `qualification.json` writes only after probe publication and temp-root cleanup succeed.

## Aggregate check and release canary

`compatibility` requires host resolution, static checks when selected, a prepared or built fork when fork lanes are selected, and every selected matrix lane to succeed. A green single-package caller PR uploads [qualification evidence for release coverage](npm-releases.md#reuse-pr-qualification) as `qualification-receipt` only when it uses the fork's pinned catalog snapshot. Supplying `fork-source-artifact` or `fork-artifact` skips this receipt because the model data can differ at the same fork commit. The canary retains separate static results for split packages and requires evidence from the same source before closing a tracker.

The daily `Pi release canary` checks fleet default branches and published npm packages against current Official and Fitch Pi, maintaining at most one GitHub issue per affected repository (closing it only when all required lanes pass with complete evidence, and retiring removed `fleet.json` trackers only when running on `fitchmultz/.github`'s default branch).
