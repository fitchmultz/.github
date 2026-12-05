# Use the shared automation

[Back to the README](../README.md)

This setup works for repositories in [`fleet.json`](../fleet.json) as well as unlisted or private repositories (whose kind and OS are derived directly from their `package.json` when called without a `repository` input). Private repositories fail closed unless `vars.SELF_HOSTED_RUNNERS` is `'true'` on a trusted same-repository event: unadmitted runs skip all jobs without spending GitHub-hosted minutes or touching home runners, and because GitHub leaves a dynamic `name:` unevaluated on skipped jobs, the required `compatibility` check remains absent rather than reporting success. Admitted private runs execute on the self-hosted home runners (`["self-hosted", "Linux", "home-linux-isolated"]` and `["self-hosted", "macOS", "ARM64"]`). Each repository provides a `check:compat` script.

## Connect a repository

1. Enable GitHub Dependabot alerts and security updates as described below, and add the shared preset that disables Renovate.
2. Add `.github/workflows/pi-compatibility.yml` calling `@main` (the reusable workflow resolves its own immutable commit SHA via `job.workflow_sha`):

   ```yaml
   name: Pi compatibility

   on:
     pull_request:
     push:
       branches: [main]

   permissions:
     contents: read

   jobs:
     compatibility:
       uses: fitchmultz/.github/.github/workflows/pi-compatibility.yml@main
   ```

   Leave `host` at its default `both` for normal extension PRs. The workflow selects the caller's repository and source commit by default.
3. Open a PR, inspect its compatibility aggregate, and require the repository's actual successful aggregate check in branch protection. The displayed check name depends on the caller's job name.

[Qualification](qualification.md) explains exact host selection, lane budgets, and artifacts. [npm releases](npm-releases.md) covers the separate publishing setup.

## Repository callers

Each repository owns its source, lockfile, package-specific `check:compat` command, and release channel. Its small workflow calls `.github/workflows/pi-compatibility.yml@main`; the reusable workflow uses GitHub's native `job.workflow_sha` and `job.workflow_repository` to check out the exact commit GitHub resolved for that run. The shared preset disables Renovate; native GitHub Dependabot handles security fixes. Ordinary dependency upgrades are manual; development lockfiles remain reproducible snapshots, not qualification targets. Review Node/Pi compatibility and the required checks before merging security PRs; automatic merge is not enabled.

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["github>fitchmultz/.github:pi-extensions"]
}
```

Host qualification resolves current releases automatically; the fork's own npm dependencies continue to follow its reviewed dependency-integration process.

## Security updates

Enable the dependency graph, Dependabot alerts, and native [Dependabot security updates](https://docs.github.com/en/code-security/dependabot/dependabot-security-updates/configuring-dependabot-security-updates) before disabling Renovate in a consuming repository:

```sh
repo=fitchmultz/REPO
gh api --method PUT "repos/$repo/vulnerability-alerts"
gh api --method PUT "repos/$repo/automated-security-fixes"
gh api "repos/$repo/automated-security-fixes"
```

The final response must report `enabled: true` and `paused: false`. Enable these settings explicitly for maintained forks too; do not unarchive retired repositories merely to run dependency automation.

Audit existing Renovate PRs **before** activating the disabled preset: [shutdown performs a one-time PR/branch cleanup](https://docs.renovatebot.com/configuration-options/#enabled). Renovate [preserves branches with another author's commits and their open PRs](https://docs.renovatebot.com/configuration-options/#prunestalebranches), although it may mark them abandoned for manual maintenance. To retain a bot-only security proposal, take ownership with an owner-authored metadata-only commit that keeps the original fix as its parent and preserves its code tree. Verify the expected branch head before publishing and verify the PR remains open afterward. Do not rely on repository-only `pruneStaleBranches: false` during shutdown: disabled initialization can reach cleanup before that setting propagates.

No `.github/dependabot.yml` is needed for security updates. Do not add a version-update schedule: routine version and digest upgrades remain manual. Native security updates can repair npm transitive lockfile dependencies that current Renovate cannot remediate. GitHub opens a PR only when it can produce a fix; alerts without a patched version or a resolvable upgrade still need maintainer attention. Keep the existing compatibility gates and review security fixes rather than enabling automatic merge.

## Rollout and administration

1. Qualify the full candidate fleet. `PI_COMPATIBILITY_SOURCE_REF` may temporarily select a coordinated rollout branch in this repository and an integrated fork caller; clear it after the extension branches merge.
   To qualify an unmerged fork candidate, dispatch `Automation CI` at the reviewed automation branch with `fork-ref` set to its full commit SHA and `source-ref: main` after changed package PRs merge (or one coordinated source branch present in every fleet repository). The run freezes latest official and candidate fork identities and qualifies all 13 repositories across 40 required Linux/macOS lanes, including 20 fork lanes. An empty `fork-ref` still resolves maintained main. This dispatch does not activate code or update canary issues.
2. Obtain the required owner-designated reviews before merging changes to `fitchmultz/.github` `main`. Callers reference `fitchmultz/.github` reusable workflows (compatibility and npm release) at `@main`, and each workflow resolves its own immutable commit SHA per run via `job.workflow_sha` (third-party GitHub Actions remain SHA-pinned).
3. Enable native GitHub Dependabot security updates for the selected repositories. Keep Renovate disabled and do not enable scheduled version updates or a second dependency updater. When switching an existing repository, close obsolete Renovate PRs and Dependency Dashboard issues after activation; preserve human-modified work and leave archived repositories untouched.
4. Require each repository's actual successful aggregate compatibility check on its default branch, preserving existing protection and useful required checks. A fork integration must include reverse-dependency qualification in its `build-check-test` aggregate.
5. Set this repository's `PI_COMPATIBILITY_ENABLED` Actions variable to `true` to enable the canary, and run it once manually. Until then both its scheduled and manual entrypoints remain disabled.

Each main merge on an enabled npm channel is queued for a release. Publish the exact checked tarball and verify package/tag/source identity; retain any package-specific live release gates. Git-only packages stay Git-delivered. Consumer updates use normal Pi package updates and a fresh process or the fork's native restart. Qualification itself never activates code.
