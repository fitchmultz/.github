import assert from "node:assert/strict";
import test from "node:test";
import { readRecord } from "../scripts/validation.mjs";
import { findStep, jobs, runStep, steps } from "./fixtures/automation-workflows.mjs";

await test("the reusable compatibility gate rejects a failed or unexpectedly skipped lane", () => {
  const gate = findStep(
    steps(jobs("pi-compatibility")["compatibility"]),
    (step) => step["id"] === "gate",
  );
  assert.equal(
    readRecord(gate["env"])["PRIVATE"],
    "${{ github.event.repository.private == true && 'true' || 'false' }}",
  );
  const admitted = {
    RESOLVE: "success",
    STATIC: "skipped",
    STATIC_REQUIRED: "false",
    OFFICIAL: "success",
    OFFICIAL_REQUIRED: "true",
    FORK_REQUIRED: "true",
    QUALIFY_FORK: "success",
    FORK: "skipped",
    FORK_ARTIFACT: "",
    PRIVATE: "true",
  };
  /** @type {readonly [NodeJS.ProcessEnv, number][]} */
  const cases = [
    [{}, 0],
    [{ STATIC_REQUIRED: "true", STATIC: "success" }, 0],
    [{ PRIVATE: "false", FORK: "success" }, 0],
    [{ PRIVATE: "false", FORK_ARTIFACT: "supplied-fork" }, 0],
    [
      {
        OFFICIAL_REQUIRED: "false",
        OFFICIAL: "skipped",
        FORK_REQUIRED: "false",
        QUALIFY_FORK: "skipped",
      },
      0,
    ],
    [{ RESOLVE: "failure" }, 1],
    [{ OFFICIAL: "skipped" }, 1],
    [{ QUALIFY_FORK: "failure" }, 1],
    [{ STATIC_REQUIRED: "true" }, 1],
    [{ PRIVATE: "false" }, 1],
  ];
  for (const [overrides, expected] of cases) {
    const result = runStep(gate, process.cwd(), { ...admitted, ...overrides });
    assert.equal(result.status, expected, `${JSON.stringify(overrides)}\n${result.stderr}`);
  }
});
