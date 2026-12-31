import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { writeJson } from "../scripts/json-io.mjs";
import { readRecord, records, string } from "../scripts/validation.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const runUrl = "https://github.com/${{ github.repository }}/actions/runs/${{ github.run_id }}";
const source = "a".repeat(40);
const automation = "b".repeat(40);
const workflowSha = "${{ job.workflow_sha }}";

/** @param {string} relPath */
const loadYaml = (relPath) => readRecord(parse(readFileSync(join(repoRoot, relPath), "utf8")));
/** @param {string} name */
const workflow = (name) => loadYaml(`.github/workflows/${name}.yml`);
/** @param {Record<string, unknown>} config @param {string} id */
const job = (config, id) => readRecord(readRecord(config["jobs"])[id]);
/** @param {ReturnType<typeof records>} steps @param {string} key @param {string} value */
const findStep = (steps, key, value) => {
  const step = steps.find((item) => item[key] === value);
  assert.ok(step, `Missing step with ${key}: ${value}`);
  return step;
};
/** @param {ReturnType<typeof records>} steps @param {string} action */
const uses = (steps, action) =>
  steps.filter((step) => typeof step["uses"] === "string" && step["uses"].startsWith(`${action}@`));

const prepareWorkflow = workflow("npm-release-prepare");
const prepareSteps = records(job(prepareWorkflow, "prepare")["steps"]);
const bumpWorkflow = workflow("npm-release-bump");
const bumpSteps = records(job(bumpWorkflow, "version")["steps"]);
const publishAction = loadYaml(".github/actions/npm-publish/action.yml");
const publishSteps = records(readRecord(publishAction["runs"])["steps"]);

/** @param {Record<string, unknown>} step @param {string} cwd @param {NodeJS.ProcessEnv} [env] */
const runBash = (step, cwd, env = {}) =>
  spawnSync("bash", ["-eo", "pipefail", "-c", string(step["run"])], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: [join(cwd, "bin"), dirname(process.execPath), process.env["PATH"]].join(delimiter),
      RUNNER_TEMP: cwd,
      ...env,
    },
  });

/** @param {string} root @param {string} name */
function stubCli(root, name) {
  const script = join(root, "automation/scripts", name);
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
}

/** @param {string} root */
function publishActionPath(root) {
  const path = join(root, "automation/.github/actions/npm-publish");
  mkdirSync(path, { recursive: true });
  return path;
}

/** @param {{ status: number | null, stdout: string, stderr: string }} result @param {string[]} args */
function expectArgs(result, args) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${JSON.stringify(args)}\n`);
}

await test("prepare isolates draft access and uses workflow-owned runner scripts", () => {
  const select = job(prepareWorkflow, "select");
  const prepare = job(prepareWorkflow, "prepare");
  assert.deepEqual(select["permissions"], { contents: "write" });
  assert.deepEqual(prepare["permissions"], { contents: "read" });
  assert.equal(prepare["needs"], "select");

  const checkouts = uses(prepareSteps, "actions/checkout").map((step) => readRecord(step["with"]));
  assert.deepEqual(
    checkouts.map(({ path }) => path),
    ["automation", "extension"],
  );
  assert.equal(checkouts[0]?.["ref"], workflowSha);

  const nativeRun = string(
    findStep(prepareSteps, "name", "Install native offline prerequisites")["run"],
  );
  assert.match(nativeRun, /bash automation\/scripts\/setup-linux-dns\.sh/);
  const aptLine = nativeRun
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /^bash automation\/scripts\/apt-install\.sh\b/.test(line));
  assert.ok(aptLine !== undefined, "Missing workflow-owned apt-install.sh invocation");
  const aptPackages = new Set(aptLine.split(/\s+/).slice(2));
  for (const pkg of ["fd-find", "ripgrep", "zstd", "attr"]) {
    assert.ok(aptPackages.has(pkg), `Missing offline prerequisite: ${pkg}`);
  }
});

await test("automation input asserts identity before checkout and remains optional for existing callers", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "automation-workflow-ref-"));
  for (const [name, id] of Object.entries({
    "npm-release": "publish",
    "npm-release-coverage": "coverage",
    "npm-release-prepare": "select",
    "npm-release-qualified": "publish",
    "pi-compatibility": "resolve",
    "resolve-hosts": "resolve",
  })) {
    const config = workflow(name);
    const call = readRecord(readRecord(config["on"])["workflow_call"]);
    const input = readRecord(readRecord(call["inputs"])["automation-ref"]);
    assert.equal(input["default"], "", name);
    assert.equal(input["required"], false, name);
    const steps = records(job(config, id)["steps"]);
    const [guard] = steps;
    assert.ok(guard);
    const env = readRecord(guard["env"]);
    assert.equal(env["LC_ALL"], "C", name);
    assert.equal(env["AUTOMATION_REF"], workflowSha, name);
    assert.equal(env["EXPECTED_AUTOMATION_REF"], "${{ inputs.automation-ref }}", name);
    const [checkout] = uses(steps, "actions/checkout");
    assert.equal(readRecord(checkout?.["with"])["ref"], workflowSha, name);
    const validate = (/** @type {string} */ expected) =>
      runBash(guard, fixture.path, {
        LC_ALL: "C",
        SOURCE_REF: source,
        AUTOMATION_REF: automation,
        EXPECTED_AUTOMATION_REF: expected,
      });
    for (const expected of ["", automation]) {
      const result = validate(expected);
      assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    }
    for (const expected of [source, automation.toUpperCase()]) {
      const result = validate(expected);
      assert.equal(result.status, 1, name);
      assert.match(result.stderr, /automation-ref must match the called workflow SHA/);
    }
  }
});

await test("prepare and publish agree on candidate, fork-host, and qualification artifacts", () => {
  const uploads = uses(prepareSteps, "actions/upload-artifact").map((step) =>
    readRecord(step["with"]),
  );
  const downloads = uses(publishSteps, "actions/download-artifact");
  const expected = [
    { name: "npm-candidate-${{ inputs.source-ref }}", path: "${{ runner.temp }}/npm-candidate" },
    { name: "npm-fork-host-${{ inputs.source-ref }}", path: "${{ runner.temp }}/fork-package" },
  ];
  assert.deepEqual(
    uploads.map(({ name, path }) => ({ name, path })),
    expected,
  );
  for (const upload of uploads) {
    assert.equal(upload["overwrite"], true);
  }
  assert.deepEqual(
    downloads.map((step) => step["with"]),
    [
      ...expected,
      { name: "npm-release-qualification", path: "${{ runner.temp }}/npm-qualification" },
    ],
  );
  assert.deepEqual(
    downloads.map((step) => step["if"]),
    [undefined, undefined, "inputs.qualified == 'true'"],
  );
  const setupNode = uses(publishSteps, "actions/setup-node")[0];
  assert.ok(setupNode);
  assert.equal("registry-url" in readRecord(setupNode["with"]), false);
});

await test("prepare recovers the candidate from the selecting attempt and validates GITHUB_SHA and RECOVERED", () => {
  const select = job(prepareWorkflow, "select");
  const upload = uses(records(select["steps"]), "actions/upload-artifact")[0];
  const download = uses(prepareSteps, "actions/download-artifact")[0];
  assert.ok(upload && download);
  assert.equal(readRecord(select["outputs"])["attempt"], "${{ github.run_attempt }}");
  assert.equal(upload["if"], "steps.select.outputs.recovered == 'true'");
  assert.equal(
    readRecord(upload["with"])["name"],
    "npm-recovered-${{ inputs.source-ref }}-${{ github.run_attempt }}",
  );
  assert.equal(download["if"], "needs.select.outputs.recovered == 'true'");
  assert.deepEqual(download["with"], {
    name: "npm-recovered-${{ inputs.source-ref }}-${{ needs.select.outputs.attempt }}",
    path: readRecord(upload["with"])["path"],
  });

  const step = findStep(prepareSteps, "id", "prepare");
  const { RECOVERED, RECOVERED_SHA256, RECOVERED_RECEIPT_SHA256 } = readRecord(step["env"]);
  assert.deepEqual(
    { RECOVERED, RECOVERED_SHA256, RECOVERED_RECEIPT_SHA256 },
    {
      RECOVERED: "${{ needs.select.outputs.recovered }}",
      RECOVERED_SHA256: "${{ needs.select.outputs.sha256 }}",
      RECOVERED_RECEIPT_SHA256: "${{ needs.select.outputs.receipt-sha256 }}",
    },
  );

  using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-release-prepare-step-"));
  const root = fixture.path;
  stubCli(root, "npm-release.mjs");
  const env = {
    GITHUB_SHA: source,
    SOURCE_REF: source,
    RELEASE_SOURCE: "parent",
    OFFICIAL_VERSION: "1.2.3",
    FORK_REF: "fork",
    RECOVERED: "false",
    RECOVERED_SHA256: "tar-hash",
    RECOVERED_RECEIPT_SHA256: "receipt-hash",
  };
  const baseArgs = [
    "prepare",
    "--source",
    "extension",
    "--source-ref",
    source,
    "--release-source",
    "parent",
    "--official-version",
    "1.2.3",
    "--fork-ref",
    "fork",
    "--fork",
    join(root, "fork-package"),
    "--output",
    join(root, "npm-candidate"),
  ];
  expectArgs(runBash(step, root, env), baseArgs);
  expectArgs(runBash(step, root, { ...env, RECOVERED: "true" }), [
    ...baseArgs,
    "--recovered",
    join(root, "npm-recovered"),
    "--recovered-sha256",
    "tar-hash",
    "--recovered-receipt-sha256",
    "receipt-hash",
  ]);
  assert.equal(runBash(step, root, { ...env, GITHUB_SHA: automation }).status, 1);
  const badRecovered = runBash(step, root, { ...env, RECOVERED: "invalid" });
  assert.equal(badRecovered.status, 1);
  assert.match(badRecovered.stderr, /Invalid recovered flag: invalid/);
});

await test("the release planner checks out the source and reports its workflow SHA", () => {
  const planWorkflow = workflow("npm-release-plan");
  const plan = job(planWorkflow, "plan");
  assert.deepEqual(planWorkflow["permissions"], { contents: "read" });
  assert.deepEqual(plan["permissions"], { contents: "write" });
  const outputs = [
    "automation-ref",
    "release",
    "source",
    "version",
    "release-source",
    "official-version",
    "fork-ref",
  ];
  assert.deepEqual(plan["outputs"], {
    "automation-ref": workflowSha,
    ...Object.fromEntries(
      outputs.slice(1).map((key) => [key, `\${{ steps.plan.outputs.${key} }}`]),
    ),
  });
  const call = readRecord(readRecord(planWorkflow["on"])["workflow_call"]);
  assert.equal(call["inputs"], undefined);
  assert.deepEqual(
    call["outputs"],
    Object.fromEntries(outputs.map((key) => [key, { value: `\${{ jobs.plan.outputs.${key} }}` }])),
  );

  const steps = records(plan["steps"]);
  const checkout = uses(steps, "actions/checkout").map((step) => readRecord(step["with"]));
  assert.equal(checkout.find((item) => item["path"] === "automation")?.["ref"], workflowSha);
  assert.deepEqual(
    checkout.find((item) => item["path"] === "extension"),
    {
      ref: "${{ github.sha }}",
      path: "extension",
      "fetch-depth": 2,
      "persist-credentials": false,
    },
  );
  const step = findStep(steps, "id", "plan");
  using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-release-plan-"));
  stubCli(fixture.path, "npm-release.mjs");
  expectArgs(runBash(step, fixture.path, { SOURCE_REF: source }), [
    "plan",
    "--source",
    "extension",
    "--source-ref",
    source,
  ]);
});

await test("host resolution and compatibility receipts report the workflow's automation SHA", () => {
  const resolved = job(workflow("resolve-hosts"), "resolve");
  assert.equal(readRecord(resolved["outputs"])["automation-ref"], workflowSha);
  const compatibility = job(workflow("pi-compatibility"), "compatibility");
  const receipt = findStep(records(compatibility["steps"]), "id", "receipt");
  assert.equal(readRecord(receipt["env"])["AUTOMATION_REF"], workflowSha);
});

await test("version reconciliation skips build setup on completion and forwards optional CLI arguments", () => {
  const version = job(bumpWorkflow, "version");
  const call = readRecord(readRecord(bumpWorkflow["on"])["workflow_call"]);
  assert.equal(readRecord(call["inputs"])["automation-ref"], undefined);
  const checkouts = uses(bumpSteps, "actions/checkout").map((step) => readRecord(step["with"]));
  assert.equal(checkouts.find((item) => item["path"] === "automation")?.["ref"], workflowSha);
  assert.equal(checkouts.find((item) => item["path"] === "extension")?.["ref"], "refs/heads/main");
  assert.deepEqual(version["environment"], { name: "release", url: runUrl });
  const cache = uses(bumpSteps, "actions/cache")[0];
  assert.ok(cache);
  for (const step of [
    findStep(bumpSteps, "id", "dependencies"),
    cache,
    findStep(bumpSteps, "name", "Use the reviewed automation npm"),
  ]) {
    assert.equal(step["if"], "github.event_name != 'workflow_run'");
  }
  const app = readRecord(findStep(bumpSteps, "id", "app")["with"]);
  assert.equal(app["owner"], undefined);
  assert.equal(app["repositories"], undefined);

  const reconcile = findStep(bumpSteps, "id", "reconcile");
  using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-release-bump-"));
  stubCli(fixture.path, "npm-version.mjs");
  const env = {
    APP_SLUG: "release-app",
    SUPERSEDE_VERSION: "",
    SUPERSEDE_SOURCE: "",
    PACKAGE_QUALIFIED: "false",
  };
  const args = ["reconcile", "--source", "extension", "--app-slug", "release-app"];
  expectArgs(runBash(reconcile, fixture.path, env), args);
  expectArgs(
    runBash(reconcile, fixture.path, {
      ...env,
      SUPERSEDE_VERSION: "1.2.3",
      SUPERSEDE_SOURCE: source,
      PACKAGE_QUALIFIED: "true",
    }),
    [...args, "--supersede-version", "1.2.3", "--supersede-source", source, "--package-qualified"],
  );
});

await test("release coverage maps evidence inputs and rejects malformed checkout refs before checkout", () => {
  const steps = records(job(workflow("npm-release-coverage"), "coverage")["steps"]);
  const guard = findStep(steps, "name", "Validate checkout refs");
  assert.equal(steps[0], guard);
  assert.deepEqual(guard["env"], {
    LC_ALL: "C",
    SOURCE_REF: "${{ inputs.source-ref }}",
    AUTOMATION_REF: workflowSha,
    EXPECTED_AUTOMATION_REF: "${{ inputs.automation-ref }}",
  });
  assert.deepEqual(findStep(steps, "id", "evidence")["env"], {
    GH_TOKEN: "${{ github.token }}",
    SOURCE_REF: "${{ inputs.source-ref }}",
    RELEASE_SOURCE: "${{ inputs.release-source }}",
    OFFICIAL_VERSION: "${{ inputs.official-version }}",
    FORK_REF: "${{ inputs.fork-ref }}",
    AUTOMATION_REF: workflowSha,
    WORKFLOW_PATH: "${{ inputs.workflow-path }}",
    REQUIRED_LANES: "${{ inputs.required-lanes }}",
    RECEIPT_NAME: "${{ inputs.receipt-name }}",
    EXTRA_JSON: "${{ inputs.extra-json }}",
  });

  using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-release-coverage-"));
  const env = {
    LC_ALL: string(readRecord(guard["env"])["LC_ALL"]),
    SOURCE_REF: source,
    AUTOMATION_REF: automation,
  };
  const valid = runBash(guard, fixture.path, env);
  assert.equal(valid.status, 0, valid.stderr);
  for (const [key, value] of Object.entries({
    SOURCE_REF: source.toUpperCase(),
    AUTOMATION_REF: `${automation}\n`,
  })) {
    const invalid = runBash(guard, fixture.path, { ...env, [key]: value });
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stderr, `${key} must be a full lowercase commit SHA\n`);
  }
});

await test("release workflows serialize publishing with least-privilege permissions and the right qualification flag", () => {
  for (const [name, qualified] of Object.entries({
    "npm-release": "false",
    "npm-release-qualified": "true",
  })) {
    const release = workflow(name);
    const publish = job(release, "publish");
    assert.equal(release["concurrency"], undefined);
    assert.deepEqual(publish["concurrency"], {
      group: "npm-publish-${{ github.repository }}",
      "cancel-in-progress": false,
    });
    assert.deepEqual(publish["environment"], { name: "npm", url: runUrl });
    assert.deepEqual(publish["permissions"], {
      ...(qualified === "true" ? { actions: "read" } : {}),
      contents: "write",
      "id-token": "write",
    });
    assert.ok(Number(publish["timeout-minutes"]) >= 25);
    const steps = records(publish["steps"]);
    const checkouts = uses(steps, "actions/checkout");
    assert.deepEqual(
      checkouts.map((checkout) => readRecord(checkout["with"])["persist-credentials"]),
      [false],
    );
    const action = findStep(steps, "uses", "./automation/.github/actions/npm-publish");
    assert.equal(readRecord(action["with"])["qualified"], qualified);
  }
});

for (const { label, steps, name, build = false } of [
  { label: "prepare automation", steps: prepareSteps, name: "Use the reviewed automation npm" },
  {
    label: "prepare package",
    steps: prepareSteps,
    name: "Use the package's reviewed build npm",
    build: true,
  },
  { label: "publish", steps: publishSteps, name: "Use the reviewed publishing npm" },
  { label: "version reconciliation", steps: bumpSteps, name: "Use the reviewed automation npm" },
]) {
  await test(`${label} uses only a valid reviewed npm pin and skips reinstalling a matching version`, () => {
    const step = findStep(steps, "name", name);
    using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-workflow-pin-"));
    const root = fixture.path;
    for (const path of ["bin", "automation", "extension"]) {
      mkdirSync(join(root, path));
    }
    const npmLog = join(root, "npm.log");
    const versionFile = join(root, "npm-version");
    const actionPath = steps === publishSteps ? publishActionPath(root) : undefined;
    writeFileSync(
      join(root, "bin/npm"),
      `#!/bin/bash
set -e
if [ "$1" = "--version" ]; then
  cat "$NPM_VERSION_FILE"
else
  printf '%s|%s\\n' "\${npm_config_ignore_scripts:-}" "$*" >> "$NPM_LOG"
  pin="\${!#}"
  printf '%s\\n' "\${pin#npm@}" > "$NPM_VERSION_FILE"
fi
`,
      { mode: 0o755 },
    );

    /** @param {Record<string, unknown>} manifest */
    const runPin = (manifest) => {
      writeFileSync(npmLog, "");
      writeFileSync(versionFile, "10.0.0\n");
      writeJson(
        join(root, "automation/package.json"),
        build ? { packageManager: "npm@12.2.3" } : manifest,
      );
      writeJson(join(root, "extension/package.json"), build ? manifest : {});
      return runBash(step, root, {
        NPM_LOG: npmLog,
        NPM_VERSION_FILE: versionFile,
        GITHUB_ACTION_PATH: actionPath,
        npm_config_ignore_scripts: string(
          readRecord(step["env"] ?? {})["npm_config_ignore_scripts"] ?? "",
        ),
      });
    };
    const install = runPin({ packageManager: "npm@11.8.0" });
    assert.equal(install.status, 0, install.stderr);
    assert.equal(
      readFileSync(npmLog, "utf8"),
      "true|exec --yes --package=npm@11.8.0 -- npm install --global --ignore-scripts npm@11.8.0\n",
    );
    assert.equal(readFileSync(versionFile, "utf8"), "11.8.0\n");

    const pinned = runPin({ packageManager: "npm@10.0.0" });
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(readFileSync(npmLog, "utf8"), "");

    const omitted = runPin({});
    if (build) {
      assert.equal(omitted.status, 0, omitted.stderr);
      assert.equal(
        readFileSync(npmLog, "utf8"),
        "true|exec --yes --package=npm@12.2.3 -- npm install --global --ignore-scripts npm@12.2.3\n",
      );
    } else {
      assert.equal(omitted.status, 1);
      assert.match(omitted.stderr, /Invalid packageManager:/);
      assert.equal(readFileSync(npmLog, "utf8"), "");
    }

    for (const invalid of [null, "", "npm@11.8.x", "pnpm@9.0.0", "npm@01.2.3"]) {
      const failed = runPin({ packageManager: invalid });
      assert.equal(failed.status, 1, `expected failure for ${JSON.stringify(invalid)}`);
      assert.match(failed.stderr, /Invalid packageManager:/);
      assert.equal(readFileSync(npmLog, "utf8"), "");
    }
  });
}

await test("the publish action requires a qualification receipt only in qualified mode", () => {
  const step = findStep(
    publishSteps,
    "name",
    "Publish the verified artifact without lifecycle scripts",
  );
  using fixture = mkdtempDisposableSync(join(tmpdir(), "npm-action-publish-"));
  const root = fixture.path;
  stubCli(root, "npm-release.mjs");
  const env = {
    GITHUB_ACTION_PATH: publishActionPath(root),
    SOURCE_REF: source,
    RELEASE_SOURCE: "parent",
    OFFICIAL_VERSION: "1.2.3",
    FORK_REF: "fork",
  };
  const args = [
    "publish",
    "--artifact",
    join(root, "npm-candidate"),
    "--fork",
    join(root, "fork-package"),
    "--source-ref",
    source,
    "--release-source",
    "parent",
    "--official-version",
    "1.2.3",
    "--fork-ref",
    "fork",
  ];
  expectArgs(runBash(step, root, { ...env, QUALIFIED: "false" }), args);
  expectArgs(runBash(step, root, { ...env, QUALIFIED: "true" }), [
    ...args,
    "--qualification",
    join(root, "npm-qualification/qualification.json"),
  ]);
  const invalid = runBash(step, root, { ...env, QUALIFIED: "invalid" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Invalid qualified flag: invalid/);
  assert.equal(invalid.stdout, "");
});
