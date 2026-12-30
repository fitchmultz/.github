# Native fork packing fixture

Five files in `scripts/` exercise the real canonical artifact API and consumer
wiring with native Git and npm, not a mock packing API:

- `npm-command.mjs`, `package-artifacts.mjs`, `package-workspaces.mjs`, and
  `release-packages.mjs` are unmodified snapshots from maintained `fitchmultz/pi`
  commit `f0da894bce0206caa285ad570bf2acdd3f5242e0` (tree
  `cce5f3fa220e3fe5473a97f262b30d6995bef0a2`).
- `local-package-install.mjs` is the unmodified maintained helper from
  `c2031ab702c8815cd738a32664293541ad184ed6`; the test links its declared `yaml`
  dependency from this repository's `node_modules` for offline execution, and
  packing uses its real `wireConsumer` with the source-bound production lock
  rather than a handwritten artifact resolver.

Refresh these files together when the upstream artifact API changes.

The owning CLI test creates small public/private workspaces and built payload
bytes. It does not build a Pi host, activate a runtime, or certify real model
data or full-host integration.
