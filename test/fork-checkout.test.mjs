import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gitRepo } from "./fixtures/automation-ci.mjs";

const helper = fileURLToPath(new URL("../scripts/checkout-fork-temp.sh", import.meta.url));

await test("the pinned fork checks out beside a .github workspace and stages only current cache inputs", (t) => {
  const f = gitRepo(t);
  const model = "packages/ai/src/providers/data/models.json";
  const catalog = "packages/ai/catalog/sources.snapshot.json.br";
  f.write("package-lock.json", "pinned lockfile\n");
  f.write(model, "pinned models\n");
  f.write(catalog, "pinned catalog\n");
  const pinned = f.commit();
  f.write("package-lock.json", "newer lockfile\n");
  f.commit();

  const workspace = join(f.root, ".github");
  const runnerTemp = join(f.root, "runner-temp");
  mkdirSync(workspace);
  mkdirSync(runnerTemp);
  /** @param {string} temp @param {...string} args */
  const run = (temp, ...args) =>
    spawnSync("bash", [helper, ...args], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...f.env,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: temp,
        GIT_ALLOW_PROTOCOL: "file",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${pathToFileURL(f.root).href}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/fitchmultz/pi.git",
      },
    });

  const checkout = run(runnerTemp, "checkout", pinned);
  assert.equal(checkout.status, 0, checkout.stderr);
  const build = join(runnerTemp, "pi-fork-build");
  assert.equal(f.git("-C", build, "rev-parse", "HEAD"), pinned);
  const stage = () => {
    const result = run(runnerTemp, "stage-cache-inputs");
    assert.equal(result.status, 0, result.stderr);
  };
  stage();
  const inputs = join(workspace, ".pi-fork-cache-inputs");
  assert.equal(readFileSync(join(inputs, "package-lock.json"), "utf8"), "pinned lockfile\n");
  assert.equal(readFileSync(join(inputs, "model-data/models.json"), "utf8"), "pinned models\n");
  assert.equal(readFileSync(join(inputs, "sources.snapshot.json.br"), "utf8"), "pinned catalog\n");
  rmSync(join(build, model));
  rmSync(join(build, catalog));
  stage();
  assert.equal(existsSync(join(inputs, "model-data/models.json")), false);
  assert.equal(existsSync(join(inputs, "sources.snapshot.json.br")), false);

  const unsafeTemp = join(f.root, ".GitHub-temp");
  mkdirSync(unsafeTemp);
  const alias = join(f.root, "temp-alias");
  symlinkSync(unsafeTemp, alias);
  const rejected = run(alias, "checkout", pinned);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr, /has a \.git\* ancestor/);
  assert.equal(existsSync(join(unsafeTemp, "pi-fork-build")), false);
});
