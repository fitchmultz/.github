import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/update-automation.mjs", import.meta.url));
const automation = "fitchmultz/.github";
const workflow = `${automation}/.github/workflows`;
const oldSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const newSha = "c".repeat(40);
const checkout = `actions/checkout@${"d".repeat(40)}`;

/** @param {string} release @param {string} compatibility @param {string} hosts */
function workflows(release, compatibility, hosts) {
  return {
    "release.yml": [
      "on: push",
      "jobs:",
      "  plan:",
      `    uses: '${workflow}/npm-release-plan.yml@${release}'  # keep @main`,
      "  prepare:",
      `    uses: ${workflow}/npm-release-prepare.yml@${release}`,
      `    with: {AUTOMATION-REF: '${release}'}`,
      "  local:",
      "    uses: ./.github/workflows/local.yml",
      "",
    ].join("\n"),
    "pr.yaml": [
      "\uFEFFon: pull_request",
      "jobs:",
      `  qualify: {uses: "${workflow}/pi-compatibility.yml@${compatibility}"}  # review`,
      "  hosts:",
      "    uses: >-",
      `      ${workflow}/resolve-hosts.yml@${hosts}`,
      "  inspect:",
      "    runs-on: ubuntu-latest",
      "    needs: hosts",
      "    steps:",
      `      - uses: '${automation}/.github/actions/setup-linux-dns@${compatibility}'`,
      `      - uses: ${checkout}`,
      `        with: {Repository: ' FitchMultz/.GitHub ', Ref: '${hosts}'}`,
      `      - uses: ${checkout}`,
      `        with: {repository: ${automation}, ref: '\${{ needs.hosts.outputs.automation-ref }}'}`,
      "      - run: |",
      `          echo 'uses: ${workflow}/resolve-hosts.yml@main'`,
      "",
    ].join("\r\n"),
    "baseline.yml": `on: pull_request\njobs:\n  baseline:\n    permissions: {}\n    uses: ${workflow}/baseline.yml@main\n`,
    "local.yml": `on: workflow_call\njobs:\n  local:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@v6\n`,
  };
}

/** @param {string} cwd @param {Record<string,string>} files */
function writeWorkflows(cwd, files) {
  execFileSync("git", ["init", "--quiet"], { cwd });
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(cwd, ".github/workflows", name), source);
  }
}

/** @param {string} cwd @param {Record<string,string>} files */
function verifyWorkflows(cwd, files) {
  for (const [name, source] of Object.entries(files)) {
    assert.equal(readFileSync(join(cwd, ".github/workflows", name), "utf8"), source, name);
  }
}

/** @param {string} cwd @param {...string} args */
function update(cwd, ...args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
}

await test("refreshes every release pin without rewriting other YAML bytes", () => {
  for (const { release, compatibility, hosts } of [
    { release: "main", compatibility: "main", hosts: "main" },
    { release: oldSha, compatibility: oldSha, hosts: oldSha },
    { release: oldSha, compatibility: otherSha, hosts: "main" },
  ]) {
    using root = mkdtempDisposableSync(join(tmpdir(), "update-automation-"));
    writeWorkflows(root.path, workflows(release, compatibility, hosts));
    const action = join(root.path, "tools", "action.yaml");
    mkdirSync(join(root.path, "tools"));
    const composite = (/** @type {string} */ ref) =>
      `runs:\n  using: composite\n  steps:\n    - uses: ${automation}/.github/actions/setup-linux-dns@${ref}\n`;
    writeFileSync(action, composite(compatibility));
    execFileSync("git", ["add", "tools/action.yaml"], { cwd: root.path });
    const result = update(root.path, newSha);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(action, "utf8"), composite(newSha));
    assert.match(result.stdout, /3 files changed/);
    verifyWorkflows(root.path, workflows(newSha, newSha, newSha));
    const repeated = update(root.path, newSha);
    assert.equal(repeated.status, 0, repeated.stderr);
    assert.match(repeated.stdout, /0 files changed/);
  }
});

await test("refuses malformed pins and invalid SHA arguments before modifying files", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "update-automation-"));
  const goodFiles = workflows("main", oldSha, otherSha);
  writeWorkflows(root.path, goodFiles);
  const invalidSha = update(root.path, "abc");
  assert.equal(invalidSha.status, 1);
  assert.match(invalidSha.stderr, /full lowercase 40-character commit SHA/);
  verifyWorkflows(root.path, goodFiles);

  const malformedFiles = {
    ...goodFiles,
    "broken.yml": `jobs:\n  hosts:\n    uses: "${workflow}/resolve-hosts.yml@"\n`,
  };
  writeWorkflows(root.path, malformedFiles);
  const malformed = update(root.path, newSha);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /broken\.yml: hosts uses: expected main or an existing full/);
  verifyWorkflows(root.path, malformedFiles);
});
