import assert from "node:assert/strict";
import test from "node:test";
import { checkRepositoryWorkflowPins } from "../scripts/workflow-pins.mjs";

const sha = "a".repeat(40);
const other = "b".repeat(40);
const workflows = "fitchmultz/.github/.github/workflows";
/** @param {string} name @param {string} [ref] */
const wf = (name, ref = sha) => `${workflows}/${name}.yml@${ref}`;
/** @param {Record<string, unknown>} inputs @param {string} [ref] */
const checkout = (inputs, ref = other) => ({ uses: `actions/checkout@${ref}`, with: inputs });
/** @param {Record<string, unknown>[]} steps */
const composite = (steps) => ({ runs: { using: "composite", steps } });

await test("only explicitly unprivileged first-party checks may float", () => {
  const uses = wf("pi-compatibility", "main");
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
    { "id-token": "read" },
  ]) {
    assert.throws(() => check({}, permissions), /explicit read-only/);
    assert.throws(() => check({ permissions }, "read-all"), /explicit read-only/);
  }
  for (const secrets of ["inherit", { key: "${{ secrets.KEY }}" }]) {
    assert.throws(() => check({ secrets }, "read-all"), /no secrets/);
    check({ uses: wf("npm-release-qualified"), secrets }, "write-all");
  }
  assert.throws(
    () => check({ uses: wf("npm-release-coverage", "main") }, "read-all"),
    /full 40-character/,
  );
});

await test("plan and bump cannot override automation-ref", () => {
  for (const [stage, key, value] of /** @type {const} */ ([
    ["plan", "automation-ref", other],
    ["plan", "automation-ref", ""],
    ["bump", "AUTOMATION-REF", other],
    ["bump", "AUTOMATION-REF", ""],
  ])) {
    const job = { uses: wf(`npm-release-${stage}`), with: { [key]: value } };
    assert.throws(
      () => checkRepositoryWorkflowPins([["release.yml", { jobs: { job } }]]),
      /do not override/,
    );
  }
});

await test("Actions input names are case-insensitive, including composite checkouts", () => {
  /** @param {string} inputRef @param {string} checkoutRef */
  const check = (inputRef, checkoutRef) => {
    const prepare = { uses: wf("npm-release-prepare"), with: { "AUTOMATION-REF": inputRef } };
    const step = checkout({ Repository: " FitchMultz/.GitHub ", Ref: checkoutRef });
    checkRepositoryWorkflowPins(
      [["release.yml", { jobs: { prepare } }]],
      [["action.yml", composite([step])]],
    );
  };
  check(sha, sha);
  for (const [inputRef, checkoutRef, error] of /** @type {const} */ ([
    [sha, other, /found multiple SHAs/],
    [sha, "main", /with\.ref/],
    [other, sha, /found multiple SHAs/],
  ])) {
    assert.throws(() => check(inputRef, checkoutRef), error);
  }
});

await test("shared checkouts only accept forwarded input from required reusable callers", () => {
  const inputs = { "Automation-Ref": { required: true, type: "string" } };
  /** @param {unknown} on @param {string} [ref] */
  const check = (on, ref = "${{ inputs.automation-ref }}") => {
    const step = checkout({ repository: "fitchmultz/.github", ref }, sha);
    checkRepositoryWorkflowPins([["checks.yml", { on, jobs: { verify: { steps: [step] } } }]]);
  };
  check({ workflow_call: { inputs } });
  for (const [on, ref] of /** @type {const} */ ([
    [{ workflow_dispatch: { inputs } }, undefined],
    [{ workflow_call: { inputs: { "automation-ref": { default: "main" } } } }, undefined],
    ["push", "${{ job.workflow_sha }}"],
  ])) {
    assert.throws(() => check(on, ref), /with\.ref/);
  }
});

await test("publisher jobs forward trusted automation refs and check out fitchmultz/.github", () => {
  /** @param {{ ref?: string, repository?: string, path?: string }} [overrides] */
  const check = ({
    ref = "${{ needs.plan.outputs.automation-ref }}",
    repository = "FitchMultz/.GitHub",
    path = "automation",
  } = {}) => {
    const release = {
      jobs: {
        plan: { uses: wf("npm-release-plan") },
        prepare: { uses: wf("npm-release-prepare") },
        candidate: {
          needs: ["plan", "prepare"],
          uses: "./.github/workflows/candidate.yml",
          with: { "AUTOMATION-REF": ref },
        },
      },
    };
    const step = checkout({
      Path: path,
      Repository: repository,
      Ref: "${{ inputs.automation-ref }}",
    });
    const candidate = {
      on: { workflow_call: { inputs: { "automation-ref": { required: true, type: "string" } } } },
      jobs: { verify: { steps: [step] } },
    };
    checkRepositoryWorkflowPins([
      [".github/workflows/release.yml", release],
      [".github/workflows/candidate.yml", candidate],
    ]);
  };

  check();
  for (const [overrides, error] of /** @type {const} */ ([
    [{ ref: "${{ needs.prepare.outputs.automation-ref }}" }, /plan or host resolver/],
    [{ ref: "${{ inputs.automation-ref }}" }, /plan or host resolver/],
    [{ ref: "" }, /plan or host resolver/],
    [{ ref: other }, /found multiple SHAs/],
    [{ ref: sha, repository: "${{ github.repository_owner }}/.github" }, /fitchmultz\/\.github/],
    [
      { ref: sha, repository: "${{ github.repository_owner }}/.github", path: "./automation/" },
      /fitchmultz\/\.github/,
    ],
  ])) {
    assert.throws(() => check(overrides), error);
  }
});

await test("a local output cannot replace the shared plan or hide an automation checkout", () => {
  /** @param {string} needs @param {string} repository @param {string} ref */
  const check = (needs, repository, ref) => {
    const plan = { outputs: { "automation-ref": "main" }, steps: [{ run: "echo plan" }] };
    const prepare = { uses: wf("npm-release-prepare") };
    const consumer = { needs, steps: [checkout({ path: "automation", repository, ref })] };
    checkRepositoryWorkflowPins([["release.yml", { jobs: { plan, prepare, consumer } }]]);
  };

  check("prepare", "other/tools", "main");
  for (const [needs, repository, ref, error] of /** @type {const} */ ([
    [
      "plan",
      "fitchmultz/.github",
      "${{ needs.plan.outputs.automation-ref }}",
      /plan or host resolver/,
    ],
    ["plan", "${{ github.repository_owner }}/.github", "main", /repository: fitchmultz\/\.github/],
    [
      "prepare",
      "${{ github.repository_owner }}/.github",
      "${{ needs.plan.outputs['automation-ref'] }}",
      /repository: fitchmultz\/\.github/,
    ],
  ])) {
    assert.throws(() => check(needs, repository, ref), error);
  }
});

await test("one release revision covers nested qualification, checkouts, and composite steps", () => {
  /** @param {Record<string, string>} [pins] */
  function check(pins = {}) {
    const release = {
      jobs: {
        plan: { uses: wf("npm-release-plan") },
        publish: {
          needs: "plan",
          uses: wf("npm-release-qualified", pins["publish"] ?? sha),
          with: { "automation-ref": pins["input"] ?? "${{ needs.plan.outputs.automation-ref }}" },
        },
        qualify: { uses: "./.github/workflows/checks.yml" },
        vendor: {
          uses: `other/repo/.github/workflows/build.yml@${other}`,
          with: { "automation-ref": "stable" },
        },
      },
    };
    const step = checkout({
      repository: "fitchmultz/.github",
      ref: pins["checkout"] ?? "${{ needs.resolve.outputs.automation-ref }}",
    });
    const checks = {
      permissions: "read-all",
      jobs: {
        resolve: { uses: wf("resolve-hosts", pins["resolve"] ?? sha) },
        run: { needs: "resolve", steps: [step, { uses: "./.github/actions/setup" }] },
      },
    };
    const setup = composite([
      { uses: `fitchmultz/.github/.github/actions/setup-linux-dns@${pins["action"] ?? sha}` },
    ]);
    checkRepositoryWorkflowPins(
      [
        [".github/workflows/npm-release.yml", release],
        [".github/workflows/checks.yml", checks],
      ],
      [[".github/actions/setup/action.yml", setup]],
    );
  }

  check();
  check({ checkout: sha, input: sha });
  assert.throws(
    () => check({ checkout: "${{ needs.other.outputs.automation-ref }}" }),
    /plan or host resolver/,
  );
  for (const key of ["publish", "resolve", "checkout", "action", "input"]) {
    assert.throws(() => check({ [key]: other }), /found multiple SHAs/, key);
    assert.throws(() => check({ [key]: "main" }), /full 40-character/, key);
  }
  assert.throws(() => check({ checkout: "${{ inputs.automation-ref || 'main' }}" }), /with\.ref/);
});
