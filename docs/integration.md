# Use the shared automation

[Back to the README](../README.md)

Supports public repositories in [`fleet.json`](../fleet.json) plus unlisted or private repositories (whose `kind` and `os` derive from `package.json` when `repository` input is omitted). Private repositories fail closed unless `vars.SELF_HOSTED_RUNNERS == 'true'`, the actor and triggering actor (and PR author on pull requests) are trusted (`fitchmultz` or `pi-durable[bot]`), and the event is a push to `main`, manual dispatch, or a same-repository pull request: unadmitted runs skip all jobs under `<caller-job> / compatibility - CI not run (no admitted free runner)` (leaving the required `<caller-job> / compatibility` check absent rather than green), while admitted private runs execute on `["self-hosted", "Linux", "home-linux-isolated"]` and `["self-hosted", "macOS", "ARM64"]`. Ordinary private compatibility runs build the fork in each fork lane and do not upload GitHub artifacts.

## Connect a repository

1. Enable GitHub Dependabot alerts and security updates (below), and extend `github>fitchmultz/.github:pi-extensions` in `renovate.json` to keep Renovate disabled:

   ```json
   {
     "$schema": "https://docs.renovatebot.com/renovate-schema.json",
     "extends": ["github>fitchmultz/.github:pi-extensions"]
   }
   ```

2. Add `.github/workflows/pi-compatibility.yml`. Non-release check callers with explicit read-only or empty permissions, no secrets, and no OIDC may call `fitchmultz/.github` workflows at `@main` (reusable workflows always check out their resolved `job.workflow_sha`, and any supplied `automation-ref` asserts an exact match rather than overriding it). Automatic-release repositories must instead pin `pi-compatibility.yml` and every other release-related `fitchmultz/.github` use to one identical reviewed lowercase 40-hex commit SHA (see [shared workflow contract](code-quality.md#shared-workflow-contract) and [caller pinning](npm-releases.md#caller-pinning-and-updates)). All external actions and container images stay pinned to full commit SHAs or `@sha256:` digests:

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

3. Require the successful caller-qualified `<caller-job> / compatibility` aggregate check (for example, `compatibility / compatibility` for the caller above) in branch protection. See [qualification](qualification.md) for host lanes and budgets and [npm releases](npm-releases.md) for automatic publishing.

To scope macOS on PRs for a repository that has shared macOS lanes, list its Darwin-sensitive paths in `fleet.json` as `darwinPaths` and add `pull-requests: read` alongside `contents: read` in the caller. Leave `platforms` at its `auto` default. If the API cannot verify the PR file list, or the repository has no `darwinPaths` list, the workflow retains its configured macOS lanes. Use `platforms: all` to force full platform coverage or `platforms: linux` for an intentionally Linux-only runtime run.

## Engineering baseline

Any repository can add this job independently of Pi qualification and publishing. Because it is a read-only check without secrets or OIDC, it may call `baseline.yml` at `@main` (including in automatic-release repositories) provided effective permissions are explicitly read-only (`contents: read`) or empty; omitted default permissions are rejected. It exposes one job named `baseline`.

```yaml
permissions:
  contents: read

jobs:
  baseline:
    uses: fitchmultz/.github/.github/workflows/baseline.yml@main
```

Public callers default to `ubuntu-latest` and can pass a Linux runner label or JSON array of labels in `runs-on`. Private callers use only `[self-hosted, Linux, home-linux-isolated]`, regardless of `runs-on`. They need `SELF_HOSTED_RUNNERS=true` and the same trusted actors and events as [Pi compatibility](../.github/workflows/pi-compatibility.yml): a push to `main`, manual dispatch, or same-repository pull request.

Require the `baseline / baseline` check (or `<caller-job> / baseline` if your caller job uses another name). Missing visibility or failed admission skips the job under `baseline - CI not run (no admitted free runner)`, so the [skipped job](https://docs.github.com/en/pull-requests/reference/status-checks) cannot satisfy that requirement or consume hosted minutes.

Tool downloads match the runner's `x86_64` or `aarch64` architecture. The workflow uses the `node-version` input when set, then the first non-blank line of `.nvmrc` or `.node-version` (stripping a UTF-8 BOM and inline `#` comments before trimming), and parses caller `package.json` only as a fallback when neither file supplies a version (`volta.node`, then a `devEngines.runtime` entry whose `name` matches `node` case-insensitively, then `engines.node`), defaulting to Node 26. `inputs.node-version` and `package.json` version strings reject CR/LF characters before trimming, and invalid fallback `package.json` JSON fails the job. Caller dependency installation uses that resolved version, while the baseline checker and pinned quality tools run on Node 26 so callers on Node 22, 24, or 26 work.

Link the [Agentic Engineering Baseline](https://fitchhub.com/standards/agent-baseline.md) from root `AGENTS.md` or `AGENTS.override.md`. The workflow runs `npm ci` for each tracked `package-lock.json` and `pnpm install --frozen-lockfile` for each tracked `pnpm-lock.yaml`, including nested projects outside `node_modules`. Both installs disable lifecycle scripts. The gate runs `tools/check-size.sh`, validates `.fitchhub/standards-record.json` via `tools/check-waivers.mjs --probe`, follows TypeScript project references, checks tracked JS/TS coverage and effective compiler options without forcing `erasableSyntaxOnly` on external callers, preserves caller `.oxlintrc.jsonc` and nested configs for type-aware Oxlint and Oxfmt, checks `ban-ts-comment` independently so inline lint exceptions cannot suppress it, verifies `command -v shellcheck` before running `actionlint`, checks shell scripts, composite action shell steps, workflows, and workflow, action, and container SHA/digest pins (including single-SHA alignment across automatic-release callers), verifies Rust workspace member `[lints] workspace = true` plus `rustfmt` and locked Clippy (requiring committed `Cargo.lock` files), and runs both Ruff checks on Python sources. No `fleet.json` entry is required.

## Security updates

Enable Dependabot alerts and automated security fixes before disabling Renovate on an active repository:

```sh
repo=fitchmultz/REPO
gh api --method PUT "repos/$repo/vulnerability-alerts"
gh api --method PUT "repos/$repo/automated-security-fixes"
gh api "repos/$repo/automated-security-fixes" # verify enabled: true, paused: false
```

Do not add a scheduled `.github/dependabot.yml` version updater; routine dependency bumps stay manual while GitHub Dependabot handles transitive lockfile security fixes under normal PR checks and review (no auto-merge). Before disabling Renovate on a repo with open Renovate PRs, preserve any needed bot-only security branch with an owner-authored metadata commit because Renovate shutdown cleans up bot-only branches regardless of `pruneStaleBranches`.

## Rollout and administration

- **Candidate fork qualification:** Dispatch `Automation CI` with `fork-ref` set to a full commit SHA and `source-ref: main` to qualify every active repository in `fleet.json` across its Linux/macOS lanes without activating code or updating canary issues.
- **Canary toggle:** Set `PI_COMPATIBILITY_ENABLED=true` in `fitchmultz/.github` Actions variables to enable scheduled and manual `Pi release canary` runs.
