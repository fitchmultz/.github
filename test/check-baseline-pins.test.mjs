import assert from "node:assert/strict";
import test from "node:test";
import { checkRepositoryWorkflowPins } from "../scripts/workflow-pins.mjs";

const sha = "a".repeat(40);
const digest = "b".repeat(64);
const actionFile = "custom/composite/action.yaml";
const workflowFile = ".github/workflows/pins.yaml";

/** @param {string} uses */
const compositeAction = (uses) => ({
  name: "Pinned action",
  description: "Pin fixture",
  runs: { using: "composite", steps: [{ uses }] },
});

/** @param {Record<string, unknown>} [overrides] @param {string} [uses] */
const pinnedWorkflow = (
  overrides = {},
  uses = `owner/repo/.github/workflows/build.yml@${sha}`,
) => ({
  on: "push",
  jobs: {
    reusable: { uses },
    build: {
      "runs-on": "ubuntu-latest",
      container: `node:26@sha256:${digest}`,
      services: { redis: { image: `redis:8@sha256:${digest}` } },
      steps: [{ uses: "./custom/composite" }],
      ...overrides,
    },
  },
});

await test("workflow-pins validates composite SHA/docker pins and workflow container/service digests", () => {
  checkRepositoryWorkflowPins(
    [[workflowFile, pinnedWorkflow()]],
    [[actionFile, compositeAction(`docker://alpine@sha256:${digest}`)]],
  );
  checkRepositoryWorkflowPins(
    [[workflowFile, pinnedWorkflow({ container: { image: `node:26@sha256:${digest}` } })]],
    [[actionFile, compositeAction(`actions/checkout@${sha}`)]],
  );

  const validAction = compositeAction(`actions/checkout@${sha}`);
  const validWf = pinnedWorkflow();
  /** @type {readonly [Record<string, unknown>, Record<string, unknown>, RegExp][]} */
  const rejected = [
    [
      validWf,
      compositeAction("actions/checkout@v4"),
      /step 1 uses: .*full 40-character commit SHA/,
    ],
    [
      validWf,
      compositeAction(`actions/checkout@${"a".repeat(39)}`),
      /step 1 uses: .*full 40-character commit SHA/,
    ],
    [
      validWf,
      compositeAction(`actions/checkout@${"A".repeat(40)}`),
      /step 1 uses: .*full 40-character commit SHA/,
    ],
    [validWf, compositeAction("docker://alpine:latest"), /step 1 uses: .*full @sha256 digest/],
    [
      pinnedWorkflow({}, "someone/.github/.github/workflows/build.yml@main"),
      validAction,
      /reusable uses: .*full 40-character commit SHA/,
    ],
    [
      pinnedWorkflow({ steps: [{ uses: "docker://alpine:latest" }] }),
      validAction,
      /build step 1 uses: .*full @sha256 digest/,
    ],
    [
      pinnedWorkflow({ container: { image: "node:26" } }),
      validAction,
      /build container: .*full @sha256 digest/,
    ],
    [
      pinnedWorkflow({ services: { redis: { image: `redis@sha256:${digest.toUpperCase()}` } } }),
      validAction,
      /build service redis: .*full @sha256 digest/,
    ],
  ];
  for (const [workflow, action, pattern] of rejected) {
    assert.throws(
      () => checkRepositoryWorkflowPins([[workflowFile, workflow]], [[actionFile, action]]),
      pattern,
    );
  }
});

await test("workflow-pins checks docker image digests in root action metadata", () => {
  checkRepositoryWorkflowPins(
    [],
    [["action.yml", { runs: { using: "docker", image: `docker://alpine@sha256:${digest}` } }]],
  );
  assert.throws(
    () =>
      checkRepositoryWorkflowPins(
        [],
        [["action.yml", { runs: { using: "docker", image: "docker://alpine:latest" } }]],
      ),
    /action\.yml: runs\.image: .*full @sha256 digest/,
  );
});
