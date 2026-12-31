# Work on the automation

[Back to the README](../README.md) · [Qualification reference](qualification.md)

Node 26 Active LTS is the primary target; Node 24 is best-effort with zero dedicated CI and is never blocked from installing (`engines.node` in [`package.json`](../package.json): `^24.24.0 || ^26.15.0`). Use the `npm` version in `packageManager`. CI runs on Node 26. Pick the checks relevant to the change and inspect Automation CI for the full suite.

## Local checks

```sh
npm ci --ignore-scripts
npm rebuild re2
npm test
node --test test/*.config.mjs
npm run check:renovate
npm run check:size
npm run check:waivers
npm run check:quality
git ls-files -z '*.sh' | xargs -0 shellcheck
node scripts/check-baseline.mjs
PI_TEST_HOST=/path/to/installed/pi-consumer npm run test:native

# Qualify an extension checkout locally against Official or packed Fitch Pi:
node scripts/qualify.mjs --repo pi-fitch-kit --source /path/to/checkout \
  --host official --target latest --output /tmp/pi-qualification

node scripts/pack-fork.mjs /path/to/built/fork /tmp/fork-package FULL_FORK_SHA
node scripts/qualify.mjs --repo pi-fitch-kit --source /path/to/checkout \
  --host fork --target /tmp/fork-package --output /tmp/pi-fork-qualification
```

Fork packing requires an already-built offline fork checkout and a new output directory. `scripts/pack-fork.mjs` emits `receipt.json` (with SHA-256/SHA-512 integrities), `manifest.json`, `package.json`, `package-lock.json`, `install-lock/package.json`, `install-lock/package-lock.json`, and `tarballs/*.tgz`. Build the fork outside `.git*` directories because TypeScript (version pinned in [`package.json`](../package.json)) can emit relative imports into sibling workspace `dist/` directories. The packer rejects declaration specifiers that escape their package. Disposable development consumers link to prepared Pi hosts via `--install-links=false`; local qualification copies dirty checkouts into a temp tree and records dirty provenance.

Use the ShellCheck, actionlint, Ruff, and ty versions pinned in [`scripts/install-baseline-tools.sh`](../scripts/install-baseline-tools.sh) and the JS/TS tool versions pinned in [`package.json`](../package.json). The baseline installation test also needs pnpm on `PATH`. The baseline command checks inline shell in composite actions. Run it from a caller's checkout using the absolute path to this repository's `scripts/check-baseline.mjs` after installing both projects' dependencies. Linux CI verifies tool archives in [`scripts/install-baseline-tools.sh`](../scripts/install-baseline-tools.sh) and gives `actionlint` the exact ShellCheck path. Automation CI adds `--with-ty` for its own Python gate; the reusable workflow and compatibility lanes do not need that tool. The [reusable workflow](integration.md#engineering-baseline) checks out its own tools at the commit resolved for the run via `job.workflow_sha`.

## Strict quality scope

Run `npm run check:size`, `npm run check:waivers`, and `npm run check:quality` from the root after the frozen install. `check:quality` uses the same Git inventory as local qualification: tracked files on disk and new, unignored files. It checks those paths against the original TypeScript project roots and Oxlint's native file selection. For diagnostics, each compiler project starts from its Git inputs and follows imports, so an ignored scratch file is checked only if the project depends on it. The gate also runs semantic lint, rejects disable directives, and checks formatting. Only [documented negative type tests](code-quality.md#this-repository) may suppress expected compiler errors. There is no generated baseline.

The [quality record](code-quality.md) maps the root and observer projects and links [`.fitchhub/standards-record.json`](../.fitchhub/standards-record.json). Keep production tools, fixtures, and tests in their owning project. The CLI copies the observer and its model into the disposable profile; runtime SDK resolution belongs to the selected host, never the development installation. Refresh the [upstream fork fixture](../test/fixtures/fork-pack/README.md) only from its source.

Extension CI selects a resolved official host via:

```sh
node scripts/select-development-host.mjs --source /path/to/extension \
  --directory /tmp/extras-host --version X.Y.Z
```

## CI scope

Automation CI runs the Node 26 unit suite in two parallel shards without development dependencies. `npm test` runs both sets locally. To reproduce one shard, use `node --test --test-shard=1/2 test/*.test.mjs` or `2/2`. Node assigns files to shards, so give each file its own fixtures and temporary directories.

Tests that need the development toolchain belong in `test/*.config.mjs`. The configuration job runs them alongside the baseline, Renovate, size, and waiver checks. Only `test/*.native.mjs` needs the installed Pi host. That job starts after host resolution, independently of the unit shards. All three suites must pass.

`node scripts/ci.mjs scope` selects fleet work for PRs and pushes:

- **Skip fleet (`fleet-required=false`):** Docs (`AGENTS.md`, `README.md`, `docs/`, `.github/readme/`), Renovate configs, `.gitignore`, `.github/workflows/baseline.yml`, repo lint/format/TS configs and quality or baseline scripts, release-only tooling (including `scripts/npm-registry-visibility.mjs`), canary reporting, `test/`, and `fleet.json` edits that only remove entries or toggle `releaseQualification`.
- **Targeted fleet:** Adding a `fleet.json` entry or changing any field on an entry other than `releaseQualification` runs only those `fitchmultz/<repo>` entries (removals and `releaseQualification` toggles skip the fleet); editing only `.github/workflows/ci.yml` or `scripts/ci.mjs` runs `fitchmultz/pi-fitch-kit` to exercise the `scope -> fleet -> automation` handoff (falling back to `all` if `pi-fitch-kit` is missing or unreadable in `fleet.json`).
- **Full fleet (`repository: all`):** Compatibility workflows and their runtime dependencies (including host resolution via `scripts/official-installer.mjs`, the CLI observer, npm packaging, and release fetching), `package.json`, `package-lock.json`, empty diffs, unreadable `fleet.json` diffs, unknown paths, and all manual `workflow_dispatch` runs. Main pushes intentionally skip fleet execution because the merged PR already qualified the tree and the daily canary re-qualifies.
- **Platform scope (`fleet-platforms`):** Manual runs, `push` events with Darwin-sensitive changes, and PRs that edit a fleet entry with macOS runtime lanes select `all`, so edited supplemental macOS lanes are tested. Other PRs that touch Darwin-sensitive qualification files, have unknown runtime changes, have an empty diff, or have an unreadable `fleet.json` diff select `fleet-pr`, which keeps the primary `macuse` macOS lanes and skips supplemental macOS lanes that packages also check in their own workflows. Remaining scoped runs, including changes limited to the five Linux-only paths (`.github/actions/setup-linux-dns/action.yml`, `scripts/apt-install.sh`, `scripts/apt_wait_locks.py`, `scripts/install-baseline-tools.sh`, and `scripts/setup-linux-dns.sh`), select `linux`, which omits all macOS runtime lanes while keeping static checks. The full fleet inventory still applies to canary and release qualification.

```sh
node scripts/ci.mjs scope --event push --base "$(git rev-parse HEAD^)" --head "$(git rev-parse HEAD)"
```
