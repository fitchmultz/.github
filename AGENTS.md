# Shared Pi automation

Follow the [Strict Oxlint and Oxfmt Engineering Standard](https://fitchhub.com/standards/oxlint-oxfmt.md) (local Appendix B record in [`docs/code-quality.md`](docs/code-quality.md)). Run `npm test`, `npm run check:quality`, and `npm run check:renovate` before finishing. `scripts/check-quality.mjs` enforces strict TypeScript, type-aware Oxlint (with zero disable or `@ts-*` suppression comments), and Oxfmt across the host-selection and quality-tooling scope.
