# Code quality adoption record

`fitchmultz/.github` applies the [Strict Oxlint and Oxfmt Engineering Standard v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md) to its existing strict scope. Adoption across the repository is still in progress.

## Runtime and toolchain

The supported Node.js ranges are `^22.23.5`, `^24.22.3`, and `>=26.13.1`. The project uses npm 12.2.0 and locks Oxlint 1.96.0, tsrs 7.1.0-beta.tsrs8, Oxfmt 0.81.0, TypeScript 7.0.2, and `@types/node` 22.20.5.

## Scope and checks

- `tsconfig.json` checks `scripts/select-development-host.mjs`, `scripts/check-quality.mjs`, `scripts/oxlint-ts-comments.mjs`, and their repository dependencies, `scripts/hosts.mjs` and `scripts/common.mjs`. It targets ES2024 and resolves modules as Node does. `skipLibCheck: false` keeps dependency declarations checked in this Node-only project.
- `.oxlintrc.json` applies the production profile to these five files. Oxlint uses tsrs for type-aware linting and enforces `repo-policy/ban-ts-comment` on checked JavaScript files because Oxlint's native `typescript/ban-ts-comment` skips `.js`/`.mjs`/`.cjs`. The gate rejects lint disable directives in the strict scope because it has no recorded exceptions.
- `.oxfmtrc.json` owns formatting for those five files, the quality configs, `package.json`, `AGENTS.md`, and the quality and development docs. The lockfile belongs to npm. No generator owns source in the strict scope.
- The other scripts, tests, fixtures, and workflow inline JavaScript are outside this strict compiler, lint, and formatter gate. They keep their existing test and workflow checks. Repository-wide adoption requires extending those three checks to the remaining maintained source.

Run `npm run check:quality` after `npm ci --ignore-scripts`. The gate runs the compiler, checks effective strictness and source membership, confirms Oxlint selects the compiler's owned files, checks directives, and verifies formatting. Automation CI's configuration job requires this gate, Renovate validation, and actionlint. Automation CI separately requires the unit tests and native Pi CLI tests.

See the [v5.8 adoption PR](https://github.com/fitchmultz/.github/pulls?q=is%3Apr+head%3Achore%2Foxlint-oxfmt-v5-8) for the verified revision, commands, and results.

## Quality exceptions

None in the strict scope. The earlier exception for using tsrs is retired because v5.8 requires tsrs.
