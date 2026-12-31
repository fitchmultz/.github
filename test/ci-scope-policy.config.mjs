import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ciWiringPath,
  fullFleetPath,
  linuxOnlyFleetPaths,
  nonFleetExact,
  nonFleetPath,
} from "../scripts/ci.mjs";
import { worktreePaths } from "../scripts/workspace.mjs";
import { jobs } from "./fixtures/automation-workflows.mjs";
import { localModuleEdges } from "./fixtures/local-module-edges.mjs";

await test("qualification cannot depend on files exempted from qualification", () => {
  const root = new URL("../", import.meta.url);
  const tracked = new Set(worktreePaths(fileURLToPath(root), true));
  for (const path of [...nonFleetExact, ...linuxOnlyFleetPaths]) {
    assert.ok(tracked.has(path), `Fleet scope lists an untracked path: ${path}`);
  }
  for (const name of ["pi-compatibility", "resolve-hosts"]) {
    const configuration = JSON.stringify(jobs(name));
    for (const path of nonFleetExact) {
      assert.ok(!configuration.includes(path), `${name} uses qualification-exempt ${path}`);
    }
  }
  for (const path of tracked) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !(fullFleetPath(path) || ciWiringPath(path))) {
      continue;
    }
    for (const target of localModuleEdges(root, path)) {
      assert.ok(!nonFleetPath(target), `${path} imports qualification-exempt ${target}`);
      assert.ok(
        linuxOnlyFleetPaths.has(path) || !linuxOnlyFleetPaths.has(target),
        `Cross-platform module ${path} imports Linux-only ${target}`,
      );
    }
  }
});
