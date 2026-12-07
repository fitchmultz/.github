# Code Quality Record

- **Standard:** `fitchmultz/.github` adopts [Oxlint/Oxfmt v5.8](https://fitchhub.com/standards/oxlint-oxfmt/v5.8.md) for its strict quality/host-selection scope (repo-wide expansion in progress).
- **Toolchain & scope:** Runtime, `npm`, `oxlint`, `tsrs`, `oxfmt`, and `typescript` in [`package.json`](../package.json); [`.oxlintrc.json`](../.oxlintrc.json), [`.oxfmtrc.json`](../.oxfmtrc.json), and [`tsconfig.json`](../tsconfig.json) cover `scripts/{select-development-host,check-quality,oxlint-ts-comments,hosts,common}.mjs`.
- **Ownership & gate:** `oxfmt` formats the strict scope and listed config/doc records (`npm` owns `package-lock.json`); acceptance is `npm run check:quality`.
- **Evidence & exceptions:** Verified in [#188](https://github.com/fitchmultz/.github/pull/188) (`be0ac16`). Active `QX-*`: none.
