import assert from "node:assert/strict";
import test from "node:test";
import { checkRepositoryWorkflowPins } from "../scripts/workflow-pins.mjs";

const sha = "a".repeat(40);
const other = "b".repeat(40);
const workflows = "fitchmultz/.github/.github/workflows";
const uses = `${workflows}/pi-compatibility.yml@main`;

await test("only explicitly unprivileged first-party checks may float", () => {
  /** @param {Record<string, unknown>} job @param {unknown} [permissions] */
  const check = (job, permissions) =>
    checkRepositoryWorkflowPins([["ci.yml", { permissions, jobs: { ci: { uses, ...job } } }]]);
  for (const permissions of ["read-all", {}, { contents: "read", "id-token": "none" }]) {
    check({}, permissions);
    check({ permissions, secrets: {} }, "write-all");
  }
  for (const permissions of [
    undefined,
    null,
    "write-all",
    { contents: "write" },
    { "id-token": "write" },
  ]) {
    assert.throws(() => check({}, permissions), /explicit read-only/);
    assert.throws(() => check({ permissions }, "read-all"), /explicit read-only/);
  }
  for (const secrets of ["inherit", { key: "${{ secrets.KEY }}" }]) {
    assert.throws(() => check({ secrets }, "read-all"), /no secrets/);
    check({ uses: `${workflows}/npm-release-qualified.yml@${sha}`, secrets }, "write-all");
  }
  assert.throws(
    () => check({ uses: `${workflows}/npm-release-coverage.yml@main` }, "read-all"),
    /full 40-character/,
  );
});

await test("plan and bump cannot redirect the executed revision", () => {
  for (const stage of ["plan", "bump"]) {
    const job = {
      uses: `${workflows}/npm-release-${stage}.yml@${sha}`,
      with: { "automation-ref": other },
    };
    assert.throws(
      () => checkRepositoryWorkflowPins([["release.yml", { jobs: { job } }]]),
      /do not override/,
    );
    job.with["automation-ref"] = "";
    assert.throws(
      () => checkRepositoryWorkflowPins([["release.yml", { jobs: { job } }]]),
      /do not override/,
    );
  }
});

await test("shared checkouts only accept forwarded input from required reusable callers", () => {
  const inputs = { "automation-ref": { required: true, type: "string" } };
  const checkout = {
    uses: `actions/checkout@${sha}`,
    with: { repository: "fitchmultz/.github", ref: "${{ inputs.automation-ref }}" },
  };
  const jobs = { verify: { steps: [checkout] } };
  const check = (/** @type {unknown} */ on) =>
    checkRepositoryWorkflowPins([["checks.yml", { on, jobs }]]);
  check({ workflow_call: { inputs } });
  assert.throws(() => check({ workflow_dispatch: { inputs } }), /with.ref/);
  assert.throws(
    () => check({ workflow_call: { inputs: { "automation-ref": { default: "main" } } } }),
    /with.ref/,
  );
  checkout.with.ref = "${{ job.workflow_sha }}";
  assert.throws(() => check("push"), /with.ref/);
});

await test("one release revision covers nested qualification, checkouts, and composite steps", () => {
  /** @param {Record<string, string>} [pins] */
  function check(pins = {}) {
    const plan = { uses: `${workflows}/npm-release-plan.yml@${sha}` };
    const publish = {
      uses: `${workflows}/npm-release-qualified.yml@${pins["publish"] ?? sha}`,
      with: { "automation-ref": pins["input"] ?? "${{ needs.plan.outputs.automation-ref }}" },
    };
    const qualify = { uses: "./.github/workflows/checks.yml" };
    const vendor = {
      uses: `other/repo/.github/workflows/build.yml@${other}`,
      with: { "automation-ref": "stable" },
    };
    const resolve = { uses: `${workflows}/resolve-hosts.yml@${pins["resolve"] ?? sha}` };
    const checkout = {
      uses: `actions/checkout@${other}`,
      with: {
        repository: "fitchmultz/.github",
        ref: pins["checkout"] ?? "${{ needs.resolve.outputs.automation-ref }}",
      },
    };
    const run = { steps: [checkout, { uses: "./.github/actions/setup" }] };
    const setup = {
      uses: `fitchmultz/.github/.github/actions/setup-linux-dns@${pins["action"] ?? sha}`,
    };
    checkRepositoryWorkflowPins(
      [
        [".github/workflows/npm-release.yml", { jobs: { plan, publish, qualify, vendor } }],
        [".github/workflows/checks.yml", { permissions: "read-all", jobs: { resolve, run } }],
      ],
      [[".github/actions/setup/action.yml", { runs: { using: "composite", steps: [setup] } }]],
    );
  }
  check();
  check({ checkout: sha, input: sha });
  for (const key of ["publish", "resolve", "checkout", "action", "input"]) {
    assert.throws(() => check({ [key]: other }), /found multiple SHAs/, key);
    assert.throws(() => check({ [key]: "main" }), /full 40-character/, key);
  }
  assert.throws(() => check({ checkout: "${{ inputs.automation-ref || 'main' }}" }), /with.ref/);
});
