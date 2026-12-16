# Automatic npm releases

[Back to the README](../README.md)

Publishes packages in [`fleet.json`](../fleet.json) with `npmRelease: "automatic"` to their declared `npmPackage`.

## Pipeline

1. **Installable-diff gate (`npm-version.mjs reconcile`):** On `main` merges, builds/packs `main` and compares every packed file, mode bit, and runtime manifest field against the latest published npm tarball. CI, test, dev-script, `devDependencies`, or `CHANGELOG.md`-only merges wait for the next package-affecting change.
2. **Signed Bot version commit:** When installable bytes change, the `Pi Durable` GitHub App (granted ruleset bypass on `pi-compatibility` while human pushes/PRs still require all checks) selects the next patch version above `package.json`, npm, and Git tags; updates `package.json` + `package-lock.json`; folds `CHANGELOG.md` `## Unreleased` and sorted `changelog.d/*.md` fragments (excluding `changelog.d/README.md`; `##` headings demoted to `###`) into `<!-- npm-release:unreleased:start/end -->` plus GitHub generated notes; runs `npm run format` when present; runs `pre-commit`/`pre-push` version reviews when `versionQualification: true` (`pi-cursor-sdk`); and fast-forwards `refs/heads/main` (`force: false`) with a GitHub-signed `chore(release): X.Y.Z` commit carrying `<!-- pi-npm-source: <sha> -->`.
3. **Candidate preparation & host probes:** Only a GitHub-verified Bot commit touching version/changelog files can trigger `npm-release.yml`. `npm-release-plan.yml` freezes the latest Official Pi version and Fitch Pi commit; `npm-release-prepare.yml` reuses an unfinished draft tarball or packs a fresh candidate without publish credentials (running `release:dry-run` if defined) and qualifies that exact tarball on both Pi hosts.
4. **Package-specific candidate qualification (`releaseQualification: true`):** Eight fleet packages bind exact-candidate proof via `npm-release.mjs qualify` and publish through `npm-release-qualified.yml`:
   - `pi-subagents`: native child-session execution against the packed tarball on both hosts.
   - `pi-agent-browser-native`: `release-qualification.yml` (`scripts/release-host.mjs`) candidate verification on Official and Fitch Pi.
   - `pi-oracle`: `release-platform.yml` packed install + `/oracle-status` loader smoke on macOS and Ubuntu.
   - `pi-codex-goal`: candidate delivery/PTY probes plus `scripts/release-interactive-pty.py` (`zai/glm-5.3-flash`) when runtime files changed.
   - `pi-cursor-sdk`: version diff review plus candidate qualification.
   - `pi-zai-mcp`: root production `npm audit` plus retained fresh-consumer tarball audit (`release-consumer-audit.yml`).
   - `pi-posthorse` & `pi-mcp-adapter`: exact-candidate runtime/SDK/type qualification on both hosts.
     Packages without `releaseQualification` (`pi-apply-edits`) publish directly via `npm-release.yml`.
5. **OIDC publication:** Rechecks ownership, source ancestry, tag, and tarball digests; creates an annotated tag and draft GitHub Release; publishes with `--ignore-scripts` via npm trusted publishing (OIDC); verifies npm registry visibility/integrity (up to 15m); finalizes the GitHub Release; and wakes `npm-version.yml` so queued merges advance.

## Recovery and superseding a failed version

Idempotent `GET`/`HEAD` calls retry transient `502`/`503`/`504` and transport errors (logging only sanitized method + public endpoint, never headers/tokens). Scheduled and manual `main` runs reconcile unfinished releases without overwriting published npm bytes (if npm already serves matching tarball bytes while the GitHub Release is still draft, `workflow_run` automatically requests up to two `rerun-failed-jobs` attempts while artifacts remain live).

To replace a failed **unpublished** automatic version after merging a fix to `main`, dispatch `npm-version.yml` with the failed Bot version commit SHA (not `pi-npm-source`):

```sh
gh workflow run npm-version.yml --repo fitchmultz/REPO --ref main \
  -f supersede-version=FAILED_VERSION \
  -f supersede-source=FAILED_VERSION_COMMIT_SHA
```

The versioner verifies the version is absent from npm, any GitHub Release is still a draft, and its `npm-release.yml` run failed (or completed with `publish` skipped), then commits a new patch version carrying prior curated notes inside `<!-- npm-release:carried:start/end -->`.

## Repository setup

- **Environments & App:** Create `main`-restricted `release` (`RELEASE_APP_CLIENT_ID`, `RELEASE_APP_PRIVATE_KEY`) and `npm` (`RELEASE_APP_PRIVATE_KEY`, trusted publisher for `npm-release.yml`) environments; pass `RELEASE_APP_PRIVATE_KEY: ${{ secrets.RELEASE_APP_PRIVATE_KEY }}` by name in the caller publish job's `secrets` block (and `RELEASE_APP_CLIENT_ID` + `RELEASE_APP_PRIVATE_KEY` in `npm-version.yml`); set repo variable `RELEASE_APP_CLIENT_ID`; and grant `Pi Durable` (App ID `5180273`) `contents: write` + `workflows: write` and ruleset `Integration` bypass (`bypass_mode: "always"`).
- **Trusted publishing:** `npm trust github PACKAGE --repo fitchmultz/REPO --file npm-release.yml --env npm --allow-publish --yes` (first-ever scoped publish uses one-time `NPM_BOOTSTRAP_TOKEN`). Set `NPM_RELEASE_ENABLED=false` to pause releases.
