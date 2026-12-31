import assert from "node:assert/strict";
import test from "node:test";
import { ciCommand, noDecision, tempDir } from "./fixtures/automation-ci.mjs";

const successful = Object.freeze({
  SCOPE: "success",
  HOSTS: "success",
  TESTS: "success",
  NATIVE: "success",
  CONFIGURATION: "success",
  FLEET_REQUIRED: "true",
  FLEET_REPOSITORY: "all",
  FLEET: "success",
  EVENT: "pull_request",
});

await test("the Automation gate fails if any prerequisite job did not succeed", (t) => {
  const ci = ciCommand(tempDir(t));
  assert.equal(ci(["check"], successful).status, 0);
  for (const [job, result] of Object.entries({
    SCOPE: "skipped",
    HOSTS: "failure",
    TESTS: "failure",
    NATIVE: "skipped",
    CONFIGURATION: "cancelled",
  })) {
    const rejected = ci(["check"], { ...successful, [job]: result });
    noDecision(rejected);
    assert.ok(rejected.stderr.includes(job), rejected.stderr);
  }
});

await test("only an unrequired fleet or a main push may skip qualification", (t) => {
  const ci = ciCommand(tempDir(t));
  const optional = { FLEET_REQUIRED: "false", FLEET_REPOSITORY: "" };
  for (const { overrides, explanation } of [
    {
      overrides: { FLEET_REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/Pi_Zai.mcp" },
      explanation: /targeted fleet qualification/,
    },
    { overrides: { ...optional, FLEET: "skipped" }, explanation: /not fleet qualification/ },
    {
      overrides: { ...optional, FLEET: "success" },
      explanation: /no fleet qualification was required/i,
    },
    { overrides: { EVENT: "push", FLEET: "skipped" }, explanation: /main push/ },
  ]) {
    const accepted = ci(["check"], { ...successful, ...overrides });
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.summary, explanation);
  }
  for (const overrides of [
    { FLEET: "skipped" },
    { EVENT: "workflow_dispatch", FLEET: "skipped" },
    { EVENT: "push", FLEET: "failure" },
    { ...optional, FLEET: "failure" },
  ]) {
    noDecision(ci(["check"], { ...successful, ...overrides }));
  }
});

await test("an invalid or missing scope selection cannot pass even with green jobs", (t) => {
  const ci = ciCommand(tempDir(t));
  for (const overrides of [
    { FLEET_REQUIRED: undefined },
    { FLEET_REQUIRED: "unknown" },
    { FLEET_REQUIRED: "false" },
    { FLEET_REPOSITORY: undefined },
    { FLEET_REQUIRED: "false", FLEET_REPOSITORY: undefined },
    { FLEET_REPOSITORY: "" },
    { FLEET_REPOSITORY: "other/pi-fitch-kit" },
    { FLEET_REPOSITORY: "fitchmultz/.." },
    { FLEET_REPOSITORY: "fitchmultz/pi-fitch-kit," },
  ]) {
    noDecision(ci(["check"], { ...successful, ...overrides }));
  }
});

await test("invalid CLI invocations fail with no side effects even with green jobs", (t) => {
  const ci = ciCommand(tempDir(t));
  for (const args of [
    ["qualify"],
    ["check", "--event", "push"],
    ["scope", "--event", "schedule"],
  ]) {
    const rejected = ci(args, successful);
    noDecision(rejected);
    assert.equal(rejected.stdout, "");
    assert.notEqual(rejected.stderr, "");
  }
});
