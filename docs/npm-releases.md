# Automatic npm releases

[Back to the README](../README.md)

Publishes packages in [`fleet.json`](../fleet.json) with `npmRelease: "automatic"` to their declared `npmPackage` using OIDC trusted publishing only. A missing registry release is an error, including for scoped packages.

## Caller pinning and updates

Follow the [shared workflow contract](code-quality.md#shared-workflow-contract): automatic-release callers pin every external `fitchmultz/.github` reference across workflows and local actions (`npm-release-bump.yml`, `npm-release-plan.yml`, `npm-release-prepare.yml`, `npm-release-coverage.yml`, `npm-release-qualified.yml` or `npm-release.yml`, `pi-compatibility.yml`, `resolve-hosts.yml`, nested qualification, shared actions, and any literal `fitchmultz/.github` checkout or `automation-ref` input) to **one identical reviewed lowercase 40-hex commit SHA**. Remove any `agent-baseline/workflow-pin` waivers; floating `@main` is rejected on release-related callers even with a waiver. Unrelated read-only `baseline.yml` callers with explicit read-only or empty permissions and no secrets or OIDC may remain at `@main`.

Preserve local `./` workflows, named secrets, explicit permissions, receipt fields, and input wiring: pass `needs.plan.outputs.automation-ref` unchanged to downstream release stages and local `fitchmultz/.github` checkouts, and `needs.resolve.outputs.automation-ref` for custom PR qualification. Do not pass `automation-ref` to `npm-release-plan.yml` or `npm-release-bump.yml` (those inputs are removed), and never check out `fitchmultz/.github` from `main`. On the other reusable workflows, `automation-ref` asserts exact equality with `job.workflow_sha` when supplied and never overrides the checked-out revision.

Check alignment in CI with the shared baseline or the caller's existing pin verifier. To refresh from `@main`, a previous SHA, or split pins, install this repository's dependencies with `npm ci --ignore-scripts` here. From the caller root, run the following command with the reviewed SHA, review the diff, and submit the workflow files together:

```sh
node PATH_TO_SHARED/scripts/update-automation.mjs SHA
```

## Pipeline

1. **Installable-diff gate (`npm-version.mjs reconcile`):** Scheduled and manual runs of `npm-version.yml` build and pack `main`, then compare packed files, executable bits, and runtime manifest fields against the latest published npm tarball. Changes confined to `CHANGELOG.md`, top-level `changelog.d/*.md` files (case-insensitive, matching `packageDifference`), version metadata (including `chord.plugins` manifests whose bytes differ only in a matching top-level `version` token, checked by `sameFile` and `versionOnly`), non-install scripts, `devDependencies`, `overrides`, `packageManager`, or `devEngines` wait for the next package-affecting change. Changes to built files, install hooks, or runtime requirements such as `engines` still count.
2. **Signed Bot version commit:** When installable bytes change, the `Pi Durable` GitHub App (granted ruleset bypass on `pi-compatibility` while human pushes/PRs still require all checks) selects the next patch version above `package.json`, npm, and Git tags; updates `package.json`, `package-lock.json`, and the string `version` in each `plugin.json` (and any sibling `package.json`) matched by `chord.plugins` directory paths or globs; folds `CHANGELOG.md` `## Unreleased` and sorted regular-file blob (`100644`/`100755`) `changelog.d/*.md` fragments (excluding `changelog.d/readme.md` case-insensitively; `##` headings demoted to `###`) into `<!-- npm-release:unreleased:start/end -->` plus GitHub generated notes; runs `npm run format` when present and copies back only `package.json`, `package-lock.json`, and `CHANGELOG.md` so plugin manifests stay byte-exact outside their version token; and fast-forwards `refs/heads/main` (`force: false`) with a GitHub-signed `chore(release): X.Y.Z` commit carrying `<!-- pi-npm-source: <sha> -->`.
3. **Candidate preparation & host probes:** Only a GitHub-verified Bot commit touching version/changelog files (including `chord.plugins` version-token updates verified by `versionOnly`) can trigger `npm-release.yml`. `npm-release-plan.yml` freezes the latest Official Pi version and Fitch Pi commit and emits the resolved 40-hex `automation-ref`; `npm-release-prepare.yml` asserts `source-ref == GITHUB_SHA`, rejects an invalid explicit `packageManager` instead of falling back, reuses a fully verified unfinished draft tarball or packs a fresh candidate without publish credentials (running `release:dry-run` if defined), verifies via `packedManifest` that every packed `chord.plugins` manifest string `version` matches `package.json`, qualifies that exact tarball on both Pi hosts, and uploads candidate and fork artifacts with `overwrite: true`.
4. **Package-specific candidate qualification (`releaseQualification: true`):** All nine automatic publishers bind exact-candidate proof via `npm-release.mjs qualify` and publish through `npm-release-qualified.yml`:
   - `pi-subagents`: native child-session execution against the packed tarball on both hosts.
   - `pi-agent-browser-native`: `release-qualification.yml` (`scripts/release-host.mjs`) candidate verification on Official and Fitch Pi.
   - `pi-apply-edits`: shipped native addon checks against the retained candidate.
   - `pi-oracle`: `scripts/release-qualification.mjs` exercises the retained candidate tarball against both Official and Fitch Pi hosts.
   - `pi-codex-goal`: candidate identity and role checks on both hosts, with deterministic delivery, restore, and fullscreen PTY proofs reused only when matching PR coverage is verified.
   - `pi-cursor-sdk`: live Cursor model catalog check and Zod installer checks for affected consumers against the retained candidate.
   - `pi-zai-mcp`: root production `npm audit` plus retained fresh-consumer tarball audit (`release-consumer-audit.yml`).
   - `pi-posthorse` & `pi-mcp-adapter`: exact-candidate runtime/SDK/type qualification on both hosts.
5. **OIDC publication:** Serialized per repository under job-level `npm-publish-*` concurrency (`cancel-in-progress: false`), publication rechecks ownership, source ancestry, tag, and tarball digests; creates an annotated tag and draft GitHub Release with uploaded `fork-host-<sha256>.tgz`, `verification-*.json`, and optional `qualification-*.json` assets; publishes with `--ignore-scripts --access=public --tag=latest --provenance` via npm trusted publishing (OIDC); verifies npm registry visibility and integrity via `scripts/npm-registry-visibility.mjs` (up to 15m); and finalizes the GitHub Release. Recovered unfinished drafts always require full verification of their tag, source ancestry, and uploaded verification assets. The `workflow_run` callback to `npm-version.yml` can recover an unfinished release but never starts another version. Queued merges wait for the next scheduled or manual run.

## Reuse PR qualification

Call `fitchmultz/.github/.github/workflows/npm-release-coverage.yml` at the repository's single aligned 40-hex automation SHA alongside preparation with `actions: read`, `contents: read`, and `pull-requests: read`. Pass the plan's `source` as `source-ref`, and its `release-source`, `official-version`, `fork-ref`, and `automation-ref` unchanged (`npm-release-coverage.yml` validates `source-ref` and `job.workflow_sha` as lowercase 40-hex SHAs before checkout and asserts that any supplied `automation-ref` matches `job.workflow_sha` exactly). Pass the same inputs to preparation, checks, and publishing. All release stages after planning require the original `release-source`.

The default PR workflow is `.github/workflows/pi-compatibility.yml`. Its successful aggregate uploads `qualification-receipt.json` in `qualification-receipt` with `testedSha`, `testedTree`, `prHead`, `prBase`, `officialVersion`, `forkRef`, `automationRef`, `lanes` (objects with string `os`, `host`, `node`), and `extra` (default `{}`). Custom PR workflows can emit the same receipt, set `workflow-path` and `receipt-name`, provide a JSON array in `required-lanes` instead of the fleet matrix, and bind additional inputs such as an editor commit via `extra-json`.

Only a verified Bot version bump can reuse a successful pull request run. The tested tree must match the bump's **actual parent**, even when the release marker names an earlier merged change. The PR head, both hosts, automation revision, required lanes, and extra inputs must match. Missing, expired, or mismatched evidence returns `covered=false` with a `reason`: run the full matrix, reusing `fork-artifact: npm-fork-host-${{ needs.plan.outputs.source }}` from preparation. When covered, skip only the matrix; still exercise the retained tarball and bind the same-run candidate proof in a job named exactly `Release qualification`, uploading `qualification.json` in artifact `npm-release-qualification`.

A skipped ancestor can silently skip publication. Use `!cancelled()` on **both** qualification and the downstream `publish` job. Require successful preparation, coverage, and candidate checks; accept skipped matrix checks only when covered. For example, with `needs: [plan, qualification]` on publish:

```yaml
if: >-
  !cancelled() && needs.plan.result == 'success' && needs.plan.outputs.release == 'true' &&
  needs.qualification.result == 'success'
```

## Recovery and superseding a failed version

Idempotent `GET`/`HEAD` calls retry transient `408`/`429`/`502`/`503`/`504` responses and transport errors (up to 4 retries with exponential backoff starting at 500 ms, 8 s backoff cap, and a 30 s cumulative wait budget) and honor `Retry-After` on `429`/`503` within that 30 s wait budget (logging only sanitized method + public endpoint, never headers/tokens). Scheduled and manual `main` runs reconcile unfinished releases without overwriting published npm bytes, requesting `rerun-failed-jobs` when the failed run still has an unexpired candidate artifact or a full `rerun` otherwise (when no run exists, dispatching `npm-release.yml` on `main` only if there is no draft release for an older commit; an older draft with no remaining run fails instead of dispatching). When npm already serves matching tarball bytes while the GitHub Release is still draft, `workflow_run` automatically requests up to two `rerun-failed-jobs` attempts only while the candidate artifact remains live.

A full rerun resolves branch references again, so the versioner requires the original run's shared workflows to name one immutable automation SHA. A failed-job rerun with a live candidate retains the original workflow revisions. For an older unpinned failure, use the supersede procedure below if the version is unpublished. If either release caller changes on `main` while the version job waits, run `npm-version.yml` again from current `main`. Ordinary package changes can still advance during reconciliation.

To replace a failed **unpublished** automatic version after merging a fix to `main`, dispatch `npm-version.yml` on `refs/heads/main` (`workflow_dispatch`) with the failed Bot version commit SHA (not `pi-npm-source`):

```sh
gh workflow run npm-version.yml --repo fitchmultz/REPO --ref main \
  -f supersede-version=FAILED_VERSION \
  -f supersede-source=FAILED_VERSION_COMMIT_SHA
```

The versioner verifies that it was invoked via `workflow_dispatch` on `npm-version.yml@refs/heads/main`, that `supersede-source` matches the latest automatic version commit (`latestBump.sha === replacement.source`), that `supersede-version` matches its manifest version (`manifest.version === replacement.version`), that `main` has advanced past that commit (`main !== replacement.source`), that the version is absent from npm, that any GitHub Release is still a draft, and that its `npm-release.yml` run failed (or completed with `publish` skipped), then commits a new patch version carrying prior curated notes inside `<!-- npm-release:carried:start/end -->`.

## Repository setup

- **Environments & App:** Create `main`-restricted `release` (`RELEASE_APP_PRIVATE_KEY`) and `npm` (`RELEASE_APP_PRIVATE_KEY`, trusted publisher for `npm-release.yml`) environments and set repository variable `RELEASE_APP_CLIENT_ID`. In `npm-version.yml`, give the caller `contents: read` and `actions: write`, pass `app-client-id` as a required `with` input (not a secret), pass `package-qualified: true` when `fleet.json` sets `releaseQualification: true`, and pass `RELEASE_APP_PRIVATE_KEY` (`required: true` in `npm-release-bump.yml`) in `secrets`; `npm-release-bump.yml` mints an App token with `permission-contents: write` only. Caller-job `permissions:` floors are `contents: write` for `npm-release-plan.yml` and `npm-release-prepare.yml`, `contents: write` and `id-token: write` for `npm-release.yml`, and `actions: read`, `contents: write`, and `id-token: write` for `npm-release-qualified.yml`. In caller publish jobs, pass `RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}` by name in `secrets`; publish workflows read `vars.RELEASE_APP_CLIENT_ID` and request both `permission-contents: write` and `permission-workflows: write`. Grant `Pi Durable` (App ID `5180273`) `contents: write` + `workflows: write` and ruleset `Integration` bypass (`bypass_mode: "always"`).
- **Trusted publishing:** Configure OIDC trusted publishing directly via `npm trust github PACKAGE --repo fitchmultz/REPO --file npm-release.yml --env npm --allow-publish --yes`. Publication uses OIDC exclusively without long-lived npm tokens.
