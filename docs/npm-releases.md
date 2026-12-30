# Automatic npm releases

[Back to the README](../README.md)

Publishes packages in [`fleet.json`](../fleet.json) with `npmRelease: "automatic"` to their declared `npmPackage`.

Call first-party reusable workflows in `fitchmultz/.github` at `@main`; each workflow checks out its own resolved `job.workflow_sha` for the run (`automation-ref` remains an optional override), while third-party Actions stay pinned to full commit SHAs. A missing registry release is an error, including for scoped packages. Only a new, owned `@fitchmultz/REPO` may temporarily set `npmBootstrap: true` for its first protected publication. Remove it immediately after publication.

## Pipeline

1. **Installable-diff gate (`npm-version.mjs reconcile`):** Scheduled and manual runs of `npm-version.yml` build and pack `main`, then compare packed files, executable bits, and runtime manifest fields against the latest published npm tarball. Changes confined to `CHANGELOG.md`, `changelog.d/`, version metadata (including `chord.plugins` manifests whose bytes differ only in a matching top-level `version` token, checked by `sameFile` and `versionOnly`), non-install scripts, `devDependencies`, `overrides`, `packageManager`, or `devEngines` wait for the next package-affecting change. Changes to built files, install hooks, or runtime requirements such as `engines` still count.
2. **Signed Bot version commit:** When installable bytes change, the `Pi Durable` GitHub App (granted ruleset bypass on `pi-compatibility` while human pushes/PRs still require all checks) selects the next patch version above `package.json`, npm, and Git tags; updates `package.json`, `package-lock.json`, and the string `version` in each `plugin.json` (and any sibling `package.json`) matched by `chord.plugins` directory paths or globs; folds `CHANGELOG.md` `## Unreleased` and sorted non-symlink (`mode !== 120000`) `changelog.d/*.md` fragments (excluding `changelog.d/readme.md` case-insensitively; `##` headings demoted to `###`) into `<!-- npm-release:unreleased:start/end -->` plus GitHub generated notes; runs `npm run format` when present and copies back only `package.json`, `package-lock.json`, and `CHANGELOG.md` so plugin manifests stay byte-exact outside their version token; and fast-forwards `refs/heads/main` (`force: false`) with a GitHub-signed `chore(release): X.Y.Z` commit carrying `<!-- pi-npm-source: <sha> -->`.
3. **Candidate preparation & host probes:** Only a GitHub-verified Bot commit touching version/changelog files (including `chord.plugins` version-token updates verified by `versionOnly`) can trigger `npm-release.yml`. `npm-release-plan.yml` freezes the latest Official Pi version and Fitch Pi commit; `npm-release-prepare.yml` reuses an unfinished draft tarball or packs a fresh candidate without publish credentials (running `release:dry-run` if defined), verifies via `packedManifest` that every packed `chord.plugins` manifest string `version` matches `package.json`, and qualifies that exact tarball on both Pi hosts.
4. **Package-specific candidate qualification (`releaseQualification: true`):** All nine automatic publishers bind exact-candidate proof via `npm-release.mjs qualify` and publish through `npm-release-qualified.yml`:
   - `pi-subagents`: native child-session execution against the packed tarball on both hosts.
   - `pi-agent-browser-native`: `release-qualification.yml` (`scripts/release-host.mjs`) candidate verification on Official and Fitch Pi.
   - `pi-apply-edits`: shipped native addon checks against the retained candidate.
   - `pi-oracle`: `release-platform.yml` packed install + `/oracle-status` loader smoke on macOS and Ubuntu.
   - `pi-codex-goal`: candidate identity and role checks on both hosts, with deterministic delivery, restore and fullscreen PTY proofs reused only when matching PR coverage is verified.
   - `pi-cursor-sdk`: live Cursor model catalog check and Zod installer checks for affected consumers against the retained candidate.
   - `pi-zai-mcp`: root production `npm audit` plus retained fresh-consumer tarball audit (`release-consumer-audit.yml`).
   - `pi-posthorse` & `pi-mcp-adapter`: exact-candidate runtime/SDK/type qualification on both hosts.
5. **OIDC publication:** Rechecks ownership, source ancestry, tag, and tarball digests; creates an annotated tag and draft GitHub Release; publishes with `--ignore-scripts` via npm trusted publishing (OIDC); verifies npm registry visibility/integrity (up to 15m); and finalizes the GitHub Release. The `workflow_run` callback to `npm-version.yml` can recover an unfinished release but never starts another version. Queued merges wait for the next scheduled or manual run.

## Reuse PR qualification

Call `fitchmultz/.github/.github/workflows/npm-release-coverage.yml@main` alongside preparation with `actions: read`, `contents: read` and `pull-requests: read`. Pass the plan's `source` as `source-ref`, and its `release-source`, `official-version`, `fork-ref` and `automation-ref` unchanged (automation defaults to the called workflow SHA). Pass the same inputs to preparation, checks and publishing. All release stages after planning require the original `release-source`.

The default PR workflow is `.github/workflows/pi-compatibility.yml`. Its successful aggregate uploads `qualification-receipt.json` in `qualification-receipt` with `testedSha`, `testedTree`, `prHead`, `prBase`, `officialVersion`, `forkRef`, `automationRef`, `lanes` (objects with string `os`, `host`, `node`) and `extra` (default `{}`). Custom PR workflows can emit the same receipt, set `workflow-path` and `receipt-name`, provide a JSON array in `required-lanes` instead of the fleet matrix, and bind additional inputs such as an editor commit via `extra-json`.

Only a verified Bot version bump can reuse a successful pull request run. The tested tree must match the bump's **actual parent**, even when the release marker names an earlier merged change. The PR head, both hosts, automation revision, required lanes and extra inputs must match. Missing, expired or mismatched evidence returns `covered=false` with a `reason`: run the full matrix, reusing `fork-artifact: npm-fork-host-${{ needs.plan.outputs.source }}` from preparation. When covered, skip only the matrix; still exercise the retained tarball and bind the same-run candidate proof in **Release qualification**.

A skipped ancestor can silently skip publication. Use `!cancelled()` on **both** qualification and the downstream `publish` job. Require successful preparation, coverage and candidate checks; accept skipped matrix checks only when covered. For example, with `needs: [plan, qualification]` on publish:

```yaml
if: >-
  !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.release == 'true' &&
  needs.qualification.result == 'success'
```

## Recovery and superseding a failed version

Idempotent `GET`/`HEAD` calls retry transient `429`/`502`/`503`/`504` responses and transport errors with bounded exponential backoff and honor `Retry-After` on `429`/`503` (logging only sanitized method + public endpoint, never headers/tokens). Scheduled and manual `main` runs reconcile unfinished releases without overwriting published npm bytes (if npm already serves matching tarball bytes while the GitHub Release is still draft, `workflow_run` automatically requests up to two `rerun-failed-jobs` attempts while artifacts remain live).

To replace a failed **unpublished** automatic version after merging a fix to `main`, dispatch `npm-version.yml` with the failed Bot version commit SHA (not `pi-npm-source`):

```sh
gh workflow run npm-version.yml --repo fitchmultz/REPO --ref main \
  -f supersede-version=FAILED_VERSION \
  -f supersede-source=FAILED_VERSION_COMMIT_SHA
```

The versioner verifies the version is absent from npm, any GitHub Release is still a draft, and its `npm-release.yml` run failed (or completed with `publish` skipped), then commits a new patch version carrying prior curated notes inside `<!-- npm-release:carried:start/end -->`.

## Repository setup

- **Environments & App:** Create `main`-restricted `release` (`RELEASE_APP_PRIVATE_KEY`) and `npm` (`RELEASE_APP_PRIVATE_KEY`, trusted publisher for `npm-release.yml`) environments and set repository variable `RELEASE_APP_CLIENT_ID`. In `npm-version.yml`, give the caller `contents: read` and `actions: write`, pass `app-client-id` as a required `with` input (not a secret), and pass `RELEASE_APP_PRIVATE_KEY` in `secrets`; `npm-release-bump.yml` mints an App token with `permission-contents: write` only. In caller publish jobs, pass `RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}` by name in `secrets`; publish workflows read `vars.RELEASE_APP_CLIENT_ID` and request both `permission-contents: write` and `permission-workflows: write`. Grant `Pi Durable` (App ID `5180273`) `contents: write` + `workflows: write` and ruleset `Integration` bypass (`bypass_mode: "always"`).
- **Trusted publishing:** `npm trust github PACKAGE --repo fitchmultz/REPO --file npm-release.yml --env npm --allow-publish --yes` (first-ever scoped publish uses one-time `NPM_BOOTSTRAP_TOKEN`). Set `NPM_RELEASE_ENABLED=false` to pause releases.
