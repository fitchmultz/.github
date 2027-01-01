# Shared Pi automation

This repository hosts the GitHub Actions that test, check, and publish Mitch's Pi packages. It is shared infrastructure, not a Pi extension or a profile page. [fleet.json](fleet.json) lists the repositories checked together and identifies which packages publish to npm automatically.

![A pull request runs checks against official Pi and Fitch Pi, then reports a single compatibility result.](.github/readme/qualification.png)

## Connect a package

Keep the source, lockfile, and package checks in your repository. Provide `check:compat` for every lane, or split out `check:static` (once per source) and `check:runtime` (per host, Node, and platform). Follow the [setup guide](docs/integration.md) to connect the shared compatibility and engineering baseline workflows and enable Dependabot security updates. Look for the **compatibility** check on pull requests.

Dependabot opens security fixes for review. Renovate is disabled, and ordinary dependency updates are manual.

For repository-owned Apple Silicon suites, use the [shared macOS workflows](docs/integration.md#repository-owned-macos-suites). Public repositories can use both GitHub-hosted macOS and isolated Tart capacity. Private repositories use admitted self-hosted runners.

## What gets checked

- **On pull requests**, the compatibility workflow tests the package against the latest stable official Pi and the current `main` branch of [Fitch Pi](https://github.com/fitchmultz/pi). It loads extensions and themes from a fresh Git install. For npm packages, it also installs the packed release and compares the tools, commands, and providers. Skills packages run their own resource checks.
- **Every day**, the Pi release canary checks default branches and published npm versions against both Pi hosts. It opens or updates a tracking issue in `fitchmultz/.github` (one per affected repository). It does not publish packages or change anyone's Pi installation.

On public and canary runs, download the `qualification-*` artifacts from the Actions run if a check fails to see the exact Pi versions, failed step, and logs. Ordinary private runs keep lane evidence in job logs instead of uploading artifacts.

## Automatic npm releases

For packages configured for automatic releases, scheduled and manual runs compare `main` with the latest published package. If the files users install changed, the release app commits a patch version, lockfile update, declared `chord.plugins` manifest version updates, and changelog entry. Merges during publication wait for the next scheduled or manual run.

The workflow tests one candidate package against both Pi hosts before publishing to npm via OIDC trusted publishing and finalizing the GitHub Release. [Release coverage](docs/npm-releases.md#reuse-pr-qualification) can reuse a green pull request's matrix when the version bump preserves the tested source and inputs. Package-specific candidate checks still apply.

## Compatibility and limits

Checks run on Linux and Apple Silicon macOS with no provider credentials. They do not replace browser, desktop, or paid-provider tests. Public cross-platform extensions support Windows on a best-effort basis without Windows CI.

## More docs

- [Repository setup and security updates](docs/integration.md)
- [Compatibility checks and the daily canary](docs/qualification.md)
- [Publishing and recovering releases](docs/npm-releases.md) · [Local development](docs/development.md) · [Code quality](docs/code-quality.md)
- **For AI agents:** see [AGENTS.md](AGENTS.md) for the architecture map, invariants, and verification commands.
