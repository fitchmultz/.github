import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { readRecord, records, string, writeJson } from "../scripts/common.mjs";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const exactNpmPattern = /\^npm@\(0\|\[1-9\]\[0-9\]\*\)\(\\\.\(0\|\[1-9\]\[0-9\]\*\)\)\{2\}\$/;

/** @param {string} relPath */
const loadYaml = (relPath) => readRecord(parse(readFileSync(join(repoRoot, relPath), "utf8")));

await test("workflow and composite action definitions enforce concurrency, artifact overwrite, DNS checkout, strict flags, and safe npm installs", () => {
  // npm-release.yml & npm-release-qualified.yml: job-level publish concurrency without queue: max
  for (const workflowPath of [
    ".github/workflows/npm-release.yml",
    ".github/workflows/npm-release-qualified.yml",
  ]) {
    const workflow = loadYaml(workflowPath);
    assert.equal(
      workflow.concurrency,
      undefined,
      `${workflowPath} should use job-level concurrency`,
    );
    const publishJob = readRecord(readRecord(workflow.jobs).publish);
    const concurrency = readRecord(publishJob.concurrency);
    assert.equal(concurrency.group, "npm-publish-${{ github.repository }}");
    assert.equal(concurrency["cancel-in-progress"], false);
    assert.equal("queue" in concurrency, false, `${workflowPath} must not set concurrency.queue`);
  }

  // npm-release-prepare.yml
  const prepareWorkflow = loadYaml(".github/workflows/npm-release-prepare.yml");
  const prepareJobs = readRecord(prepareWorkflow.jobs);
  const selectJob = readRecord(prepareJobs.select);
  assert.equal(selectJob["timeout-minutes"], 5);

  const prepareSteps = records(readRecord(prepareJobs.prepare).steps);
  const sparseStep = prepareSteps.find((step) => step.id === "workflow-scripts");
  assert.ok(sparseStep);
  assert.match(
    string(readRecord(sparseStep.with)["sparse-checkout"]),
    /\/scripts\/setup-linux-dns\.sh/,
  );

  const dnsStep = prepareSteps.find((step) => step.name === "Install native offline prerequisites");
  assert.ok(dnsStep);
  assert.match(string(dnsStep.run), /bash "\$APT_INSTALL_ROOT\/scripts\/setup-linux-dns\.sh"/);

  for (const stepName of [
    "Use the reviewed automation npm",
    "Use the package's reviewed build npm",
  ]) {
    const step = prepareSteps.find((item) => item.name === stepName);
    assert.ok(step, `missing step ${stepName}`);
    const runScript = string(step.run);
    assert.match(runScript, exactNpmPattern);
    assert.match(runScript, /npm_config_ignore_scripts=true/);
    assert.match(runScript, /npm install --global --ignore-scripts/);
  }

  const prepareStep = prepareSteps.find((step) => step.id === "prepare");
  assert.ok(prepareStep);
  assert.match(string(prepareStep.run), /test "\$SOURCE_REF" = "\$GITHUB_SHA"/);
  assert.match(string(prepareStep.run), /case "\$RECOVERED" in/);

  const uploads = prepareSteps.filter(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"),
  );
  assert.equal(uploads.length, 2);
  for (const upload of uploads) {
    assert.equal(readRecord(upload.with).overwrite, true);
  }

  // .github/actions/npm-publish/action.yml
  const publishAction = loadYaml(".github/actions/npm-publish/action.yml");
  const actionSteps = records(readRecord(publishAction.runs).steps);
  const setupNode = actionSteps.find(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/setup-node@"),
  );
  assert.ok(setupNode);
  assert.equal("registry-url" in readRecord(setupNode.with), false);

  const npmInstallStep = actionSteps.find(
    (step) => step.name === "Use the reviewed publishing npm",
  );
  assert.ok(npmInstallStep);
  assert.match(string(npmInstallStep.run), exactNpmPattern);
  assert.match(string(npmInstallStep.run), /npm_config_ignore_scripts=true/);
  assert.match(string(npmInstallStep.run), /npm install --global --ignore-scripts/);

  const publishStep = actionSteps.find(
    (step) => step.name === "Publish the verified artifact without lifecycle scripts",
  );
  assert.ok(publishStep);
  assert.match(string(publishStep.run), /case "\$QUALIFIED" in/);

  // npm-release-plan.yml
  const planWorkflow = loadYaml(".github/workflows/npm-release-plan.yml");
  const planSteps = records(readRecord(readRecord(planWorkflow.jobs).plan).steps);
  const planStep = planSteps.find((step) => step.id === "plan");
  assert.ok(planStep);
  const planRun = string(planStep.run);
  const planIndex = planRun.indexOf("node automation/scripts/npm-release.mjs plan");
  const resolveIndex = planRun.indexOf(
    'RESOLVED_AUTOMATION_REF="$(git -C automation rev-parse HEAD)"',
  );
  const emitIndex = planRun.indexOf("printf 'automation-ref=%s\\n' \"$RESOLVED_AUTOMATION_REF\"");
  assert.ok(planIndex >= 0 && resolveIndex > planIndex && emitIndex > resolveIndex);
});

await test("npm-release-prepare.yml rejects an invalid explicit packageManager instead of falling back to automation/package.json", (t) => {
  const prepareWorkflow = loadYaml(".github/workflows/npm-release-prepare.yml");
  const prepareSteps = records(readRecord(readRecord(prepareWorkflow.jobs).prepare).steps);
  const buildNpmStep = prepareSteps.find(
    (step) => step.name === "Use the package's reviewed build npm",
  );
  assert.ok(buildNpmStep);
  const script = string(buildNpmStep.run);

  const root = mkdtempSync(join(tmpdir(), "npm-prepare-pm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "bin");
  mkdirSync(binDir);
  mkdirSync(join(root, "automation"));
  mkdirSync(join(root, "extension"));
  writeJson(join(root, "automation/package.json"), { packageManager: "npm@12.2.3" });
  const npmLog = join(root, "npm.log");
  writeFileSync(
    join(binDir, "npm"),
    `#!/usr/bin/env bash
if [ "$1" = "--version" ]; then
  echo "10.0.0"
  exit 0
fi
printf '%s|%s\\n' "\${npm_config_ignore_scripts:-}" "$*" >> "${npmLog}"
`,
    { mode: 0o755 },
  );
  /** @param {Record<string,unknown>} extManifest */
  const runStep = (extManifest) => {
    writeFileSync(npmLog, "");
    writeJson(join(root, "extension/package.json"), extManifest);
    return spawnSync("bash", ["-e", "-c", script], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
  };

  // Omitted packageManager falls back to automation/package.json
  const fallback = runStep({ name: "pi-oracle", version: "1.0.0" });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(
    readFileSync(npmLog, "utf8"),
    /^true\|exec --yes --package=npm@12\.2\.3 -- npm install --global --ignore-scripts npm@12\.2\.3$/m,
  );

  // Explicit valid packageManager is honored
  const validPin = runStep({ name: "pi-oracle", version: "1.0.0", packageManager: "npm@11.8.0" });
  assert.equal(validPin.status, 0, validPin.stderr);
  assert.match(
    readFileSync(npmLog, "utf8"),
    /^true\|exec --yes --package=npm@11\.8\.0 -- npm install --global --ignore-scripts npm@11\.8\.0$/m,
  );

  // Invalid explicit packageManager (including explicit null) fails closed instead of falling back
  for (const invalid of [null, "", 123, {}, "npm@11.8.x", "pnpm@9.0.0"]) {
    const failed = runStep({ name: "pi-oracle", version: "1.0.0", packageManager: invalid });
    assert.equal(failed.status, 1, `expected failure for ${JSON.stringify(invalid)}`);
    assert.match(failed.stderr, /Invalid packageManager:/);
    assert.equal(readFileSync(npmLog, "utf8"), "");
  }
});
