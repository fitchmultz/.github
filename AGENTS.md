# Shared Pi automation

Run `npm test`, `npm run check:quality`, and `npm run check:renovate` before finishing. `scripts/check-quality.mjs` enforces strict TypeScript, type-aware Oxlint (with zero disable or `@ts-*` suppression comments), and Oxfmt across the host-selection and quality-tooling scope.
