# Qualification reference

[Back to the README](../README.md) · [Repository setup](integration.md) · [Local reproduction](development.md)

## Host resolution and isolation

Every package PR, fleet run, canary, and npm release qualifies **latest stable official Pi** and **latest maintained `fitchmultz/pi` `main`** (or an explicit full-SHA `fork-ref`; see [CI scope](development.md#ci-scope) for automation repo skips). `resolve-hosts.yml` (`resolveHostTargets`) freezes both identities once per workflow run and verifies the entire official Pi workspace cohort against GitHub release digests and `SHA256SUMS` before scheduling lanes, failing closed on partial publication.

The `host` input accepts `both` (default) or `fork` (used by `fitchmultz/pi` reverse-dependency qualification with `repository: all` and `fork-source-artifact`, skipping official npm queries so unrelated upstream issues never block fork work).

- **Official host:** Installed via `npm ci --ignore-scripts --omit=dev --include=optional` from the verified release lock.
- **Fitch Pi host:** Built once per workflow and packed via `produceArtifactSet(..., { build: false })` + `wireConsumer`, shared across all fork lanes with SHA-256/SHA-512 receipts.
- **Consumer & CLI probes:** Development checks link the selected host cohort via `--install-links=false` after `npm ci --dry-run --ignore-scripts` and restore `package.json`/`package-lock.json` byte-for-byte before packing. Each lane also installs a fresh production Git checkout (plus packed tarball for npm packages), selects an inert observer model with empty profiles, compares registered/active tools, commands, and providers through the real Pi CLI, and validates shipped themes via `DefaultResourceLoader`.

## Platforms, runner setup, and lane matrix

CI qualification runs on Apple Silicon macOS and Linux across the 13 active repositories in [`fleet.json`](../fleet.json) (40 total lanes: 20 official + 20 fork; public cross-platform extensions offer best-effort Windows support without Windows CI lanes):

- **Node/OS matrix:** Ordinary fleet entries run the diagonal pair (`official` on Node `24`, `fork` on Node `26`). Entries with `nodes: ["24", "26"]` (`pi-subagents`, `pi-apply-edits`, `macuse`, `pi-posthorse`, `pi-agent-browser-native`) test both hosts on both Node majors; `extraPlatforms: ["macos-latest"]` (`pi-subagents`, `pi-apply-edits`) adds macOS Node `26` lanes; `macuse` runs on `macos-latest`.
- **Linux runner setup:** GitHub-hosted Linux lanes run `scripts/setup-linux-dns.sh` (`.github/actions/setup-linux-dns`, adding Cloudflare `1.1.1.1`/`1.0.0.1` and Quad9 `9.9.9.9` to `systemd-resolved`) with 5-minute `apt-get` timeouts and private `/var/tmp/pc-*` temp roots (macOS uses short `/tmp` roots for Unix sockets). Self-hosted isolated Linux VMs skip `setup-linux-dns.sh` (using the host proxy) and set `vm.overcommit_memory=1` for Oxlint virtual arenas. `pi-agent-skills` Linux lanes preinstall digest-checked D2, PMD, `uv`, `librsvg`, and `jq`.
  The workflow's `scripts/apt-install.sh` waits for APT and dpkg locks, restores missing or empty Ubuntu sources only on GitHub-hosted runners using Canonical's archive and the Ubuntu signing key, and fails on any index error before installing packages. `automation-ref` still pins the checkout used for qualification and release tooling without changing which revision provides the APT installer.
- **Command budgets:** Default contract watchdog is 10 minutes, overridden per repo/OS via `contractTimeoutMs` in `fleet.json` (20m–30m for `pi-posthorse`, `pi-apply-edits`, `pi-agent-browser-native`; 59m contract / 120m job for `pi-subagents`). `qualification.json` writes only after probe publication and temp-root cleanup succeed.

## Aggregate check and release canary

`compatibility` requires host resolution, any fork artifact, and every matrix lane to succeed (retaining `qualification-*` provenance and logs).

The daily `Pi release canary` checks fleet default branches and published npm packages against current Official and Fitch Pi, maintaining at most one GitHub issue per affected repository (closing it only when all required lanes pass with complete evidence, and retiring removed `fleet.json` trackers only when running on `fitchmultz/.github`'s default branch).
