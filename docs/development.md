# Work on the automation

[Back to the README](../README.md) · [Qualification reference](qualification.md)

Use Node `>=24.22.3` and the `npm` version in `packageManager` for full local validation (unit and native CLI tests also support Node `^22.23.5` and `>=26.13.1`):

## Local checks

```sh
npm ci --ignore-scripts
npm rebuild re2
npm test
npm run check:renovate
npm run check:quality
actionlint
PI_TEST_HOST=/path/to/installed/pi-consumer npm run test:native

# Qualify an extension checkout locally against Official or packed Fitch Pi:
node scripts/qualify.mjs --repo pi-fitch-kit --source /path/to/checkout \
  --host official --target latest --output /tmp/pi-qualification

node scripts/pack-fork.mjs /path/to/built/fork /tmp/fork-package FULL_FORK_SHA
node scripts/qualify.mjs --repo pi-fitch-kit --source /path/to/checkout \
  --host fork --target /tmp/fork-package --output /tmp/pi-fork-qualification
```

Fork packing requires an already-built offline fork checkout and a new output directory (retaining `tarballs/`, `install-lock/`, `receipt.json`, and SHA-256/SHA-512 integrities). Disposable development consumers link to prepared Pi hosts via `--install-links=false`; local qualification copies dirty checkouts into a temp tree and records dirty provenance.

## Strict quality scope

`npm run check:quality` (`scripts/check-quality.mjs`) checks `scripts/select-development-host.mjs`, `scripts/check-quality.mjs`, `scripts/oxlint-ts-comments.mjs`, and every repository module resolved by `tsconfig.json` (`scripts/hosts.mjs`, `scripts/common.mjs`), plus formatting on config/doc records (see [`code-quality.md`](code-quality.md)). Zero lint or `@ts-*` suppressions are permitted. List any newly imported strict-scope module in `tsconfig.json#files` so Oxlint receives compiler types for it.

Extension CI selects a resolved official host via:

```sh
node scripts/select-development-host.mjs --source /path/to/extension \
  --directory /tmp/extras-host --version X.Y.Z
```

## CI scope

`node scripts/ci.mjs scope` classifies changes on PRs and pushes so `Automation CI` runs only required fleet work while always running host resolution, Node 22.23.5/24/26 unit+native tests, Renovate validation, `actionlint`, and `check:quality`:

- **Skip fleet (`fleet-required=false`):** Docs (`AGENTS.md`, `README.md`, `docs/`, `.github/readme/`), Renovate configs, repo lint/format/TS configs & quality scripts, npm-release workflows/actions/scripts, canary/observer scripts, `test/`, and `fleet.json` edits that only remove entries or toggle `releaseQualification` / `versionQualification`.
- **Targeted fleet:** Adding or editing compatibility fields on specific `fleet.json` entries runs only those `fitchmultz/<repo>` entries; editing only `.github/workflows/ci.yml` or `scripts/ci.mjs` runs `fitchmultz/pi-fitch-kit` to exercise the `scope -> fleet -> automation` handoff.
- **Full fleet (`repository: all`, 40 Linux/macOS lanes):** Compatibility workflows, host/qualification/DNS/matrix scripts, `package.json`, `package-lock.json`, unreadable `fleet.json` diffs, unknown paths, and all manual `workflow_dispatch` runs. Main pushes intentionally skip fleet execution because the merged PR already qualified the tree and the daily canary re-qualifies.

```sh
node scripts/ci.mjs scope --event push --base "$(git rev-parse HEAD^)" --head "$(git rev-parse HEAD)"
```
