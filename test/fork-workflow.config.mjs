import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { minimatch } from "minimatch";
import { readRecord, string } from "../scripts/validation.mjs";
import { gitRepo } from "./fixtures/automation-ci.mjs";
import { findRun, findStep, jobs, runStep, steps, uses } from "./fixtures/automation-workflows.mjs";
import { localModuleEdges } from "./fixtures/local-module-edges.mjs";

const compatibility = jobs("pi-compatibility");
const pack = steps(compatibility["fork-package"]);
const stage = "checkout-fork-temp.sh stage-cache-inputs";
const packScript = "scripts/pack-fork.mjs";
const publicOnly = "toJSON(github.event.repository.private) == 'false'";

await test("both packaged-host caches hash the current checkout and the transitive packer inputs", () => {
  const root = new URL("../", import.meta.url);
  const sources = new Set([packScript]);
  for (const source of sources) {
    for (const target of localModuleEdges(root, source)) {
      sources.add(target);
    }
  }
  for (const pipeline of [pack, steps(jobs("npm-release-prepare")["prepare"])]) {
    const stageStep = findRun(pipeline, stage);
    const cache = findStep(
      pipeline,
      (step) => step["id"] === "package-cache" && uses(step, "actions/cache"),
    );
    assert.ok(pipeline.indexOf(stageStep) < pipeline.indexOf(cache));
    const key = string(readRecord(cache["with"])["key"]);
    assert.match(key, /\.fork-ref\b/);
    assert.doesNotMatch(key, /workflow_sha|automation-ref/);
    const patterns = [...key.matchAll(/hashFiles\(([^)]+)\)/g)].flatMap(([, args]) =>
      [...(args ?? "").matchAll(/'([^']+)'/g)].map(([, pattern]) => pattern ?? ""),
    );
    for (const path of [
      "automation/package.json",
      "automation/scripts/checkout-fork-temp.sh",
      ...[...sources].map((source) => `automation/${source}`),
      ".pi-fork-cache-inputs/package-lock.json",
      ".pi-fork-cache-inputs/sources.snapshot.json.br",
      ".pi-fork-cache-inputs/model-data/models.json",
    ]) {
      assert.ok(
        patterns.some((pattern) => minimatch(path, pattern)),
        `Cache key does not hash ${path}`,
      );
    }
  }
});

await test("a packaged-host cache hit does not restore a redundant npm tarball cache", () => {
  const node = findStep(pack, (step) => uses(step, "actions/setup-node"));
  const options = readRecord(node["with"]);
  assert.equal(options["package-manager-cache"], false);
  assert.equal(options["cache"], undefined);
  const tarballs = findStep(
    pack,
    (step) => uses(step, "actions/cache") && step["id"] !== "package-cache",
  );
  assert.equal(tarballs["if"], "steps.package-cache.outputs.cache-hit != 'true'");
});

await test("ordinary private compatibility does not upload artifacts", () => {
  const publish = "inputs.check-published";
  const permitted = new Set([
    publicOnly,
    `!cancelled() && ${publish}`,
    `!cancelled() && (${publish} || ${publicOnly})`,
    `!cancelled() && steps.receipt.outcome == 'success' && ${publicOnly}`,
  ]);
  for (const [id, job] of Object.entries(compatibility)) {
    for (const step of steps(job).filter((candidate) =>
      uses(candidate, "actions/upload-artifact"),
    )) {
      const guard = string(step["if"])
        .replace(/^\$\{\{\s*|\s*\}\}$/g, "")
        .replaceAll(/\s+/g, " ");
      assert.ok(
        permitted.has(guard),
        `${id} can upload without an approved public/publish condition: ${guard}`,
      );
    }
  }
  const receipt = findStep(
    steps(compatibility["compatibility"]),
    (step) => step["id"] === "receipt",
  );
  assert.ok(
    string(receipt["if"]).includes(
      `github.event_name == 'pull_request' && inputs.repository == '' && ${publicOnly} &&`,
    ),
  );
  assert.ok(string(readRecord(compatibility["fork-package"])["if"]).endsWith(`${publicOnly} }}`));
});

await test("private fork lanes run a local offline build when no packaged host is supplied", () => {
  const fork = readRecord(compatibility["qualify-fork"]);
  const lane = steps(fork);
  assert.match(
    string(fork["if"]),
    /inputs\.fork-artifact != '' \|\| github\.event\.repository\.private == true\) && needs\.fork-package\.result == 'skipped'/,
  );
  const download = findStep(
    lane,
    (step) =>
      uses(step, "actions/download-artifact") &&
      string(readRecord(step["with"])["name"]).includes("inputs.fork-artifact"),
  );
  assert.equal(
    download["if"],
    `matrix.host == 'fork' && (inputs.fork-artifact != '' || ${publicOnly})`,
  );
  const checkout = findRun(lane, "checkout-fork-temp.sh checkout");
  const build = findRun(lane, packScript);
  const localOnly =
    "matrix.host == 'fork' && inputs.fork-artifact == '' && toJSON(github.event.repository.private) == 'true'";
  assert.equal(checkout["if"], localOnly);
  assert.equal(build["if"], localOnly);
  assert.equal(readRecord(checkout["env"])["FORK_REF"], "${{ needs.resolve.outputs.fork-ref }}");
  assert.equal(readRecord(build["env"])["PI_OFFLINE"], "1");
  assert.equal(readRecord(build["env"])["PI_TELEMETRY"], "0");
  assert.ok(lane.indexOf(checkout) < lane.indexOf(build));
});

await test("private fork builds restore supplied model data only for the checked-out commit", (t) => {
  const lane = steps(compatibility["qualify-fork"]);
  const restore = findRun(lane, ".artifacts/source.tar.gz");
  const build = findRun(lane, packScript);
  const download = findStep(
    lane,
    (step) =>
      uses(step, "actions/download-artifact") &&
      readRecord(step["with"])["name"] === "${{ inputs.fork-source-artifact }}",
  );
  assert.equal(restore["if"], download["if"]);
  assert.ok(string(restore["if"]).includes("inputs.fork-source-artifact != ''"));
  assert.equal(
    readRecord(download["with"])["path"],
    `${string(restore["working-directory"])}/.artifacts`,
  );
  assert.ok(
    lane.indexOf(download) < lane.indexOf(restore) && lane.indexOf(restore) < lane.indexOf(build),
  );

  const f = gitRepo(t);
  f.write("README.md", "pinned source\n");
  const pinned = f.commit();
  f.write("snapshot/models.json", "native model data\n");
  f.write(".artifacts/source.commit", `${"f".repeat(40)}\n`);
  execFileSync("tar", ["-czf", ".artifacts/source.tar.gz", "snapshot/models.json"], {
    cwd: f.root,
  });
  const output = join(f.root, "models.json");
  const rejected = runStep(restore, f.root, f.env);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.equal(existsSync(output), false);
  f.write(".artifacts/source.commit", `${pinned}\n`);
  const accepted = runStep(restore, f.root, f.env);
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(readFileSync(output, "utf8"), "native model data\n");

  f.write("catalog-models.json", "catalog model data\n");
  f.write(
    "automation/scripts/pack-fork.mjs",
    "import { copyFileSync } from 'node:fs'; copyFileSync('models.json', process.argv[3]);\n",
  );
  const run = `npm() {
    if [[ " $* " == *" hydrate-model-data "* ]]; then cp catalog-models.json models.json; fi
  }\n${string(build["run"])}`;
  for (const [source, expected] of /** @type {const} */ ([
    ["native-source", "native"],
    ["", "catalog"],
  ])) {
    const result = runStep({ ...build, run }, f.root, {
      ...f.env,
      FORK_REF: pinned,
      SOURCE_ARTIFACT: source,
      GITHUB_WORKSPACE: f.root,
      RUNNER_TEMP: f.root,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(f.root, "fork-package"), "utf8"), `${expected} model data\n`);
  }
});
