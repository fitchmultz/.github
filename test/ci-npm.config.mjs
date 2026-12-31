import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { string } from "../scripts/validation.mjs";
import { tempDir } from "./fixtures/automation-ci.mjs";
import { findRun, jobs, runStep, steps } from "./fixtures/automation-workflows.mjs";

// Model the npm process boundary without contacting a registry or installing on the host.
const npm = `
npm() {
  if [[ "$1" == --version ]]; then
    cat "$INSTALLED_VERSION"
    return
  fi
  local target="\${!#}"
  [[ " $* " == *" --ignore-scripts "* ]] || return 97
  case "$1" in
    exec)
      [[ "\${npm_config_ignore_scripts:-}" == true && " $* " == *" --package=$target "* ]] || return 98
      ;;
    install) ;;
    *) return 99 ;;
  esac
  printf '%s\\n' "\${target#npm@}" > "$INSTALLED_VERSION"
}
`;

await test("Automation CI rejects unpinned npm and switches exact pins without lifecycle scripts", (t) => {
  const workflow = jobs("ci");
  const bootstrap = (/** @type {string} */ id) =>
    findRun(steps(workflow[id]), 'require("./package.json")');
  const step = bootstrap("configuration");
  assert.equal(bootstrap("tests")["run"], step["run"]);
  const root = tempDir(t);
  const installedPin = join(root, "version");
  for (const { requested, status, version } of [
    { requested: "npm@latest", status: 1, version: "12.2.0" },
    { requested: "npm@12.2.0", status: 0, version: "12.2.0" },
    { requested: "npm@13.0.0", status: 0, version: "13.0.0" },
  ]) {
    writeFileSync(installedPin, "12.2.0\n");
    writeFileSync(join(root, "package.json"), JSON.stringify({ packageManager: requested }));
    const result = runStep({ ...step, run: npm + string(step["run"]) }, root, {
      INSTALLED_VERSION: installedPin,
    });
    assert.equal(result.status, status, `${requested}\n${result.stderr}`);
    assert.equal(readFileSync(installedPin, "utf8").trim(), version);
  }
});

await test("extension static checks keep the default npm unless a different exact pin is requested", (t) => {
  const step = findRun(
    steps(jobs("pi-compatibility")["static"]),
    'require("./extension/package.json")',
  );
  const root = tempDir(t);
  mkdirSync(join(root, "extension"));
  for (const requested of [undefined, "npm@latest", "npm@12.2.0", "npm@13.0.0"]) {
    const run = tempDir(t);
    const installedPin = join(run, "version");
    const pathFile = join(run, "path");
    writeFileSync(installedPin, "12.2.0\n");
    writeFileSync(
      join(root, "extension/package.json"),
      JSON.stringify({ packageManager: requested }),
    );
    const result = runStep({ ...step, run: npm + string(step["run"]) }, root, {
      INSTALLED_VERSION: installedPin,
      RUNNER_TEMP: run,
      GITHUB_PATH: pathFile,
    });
    assert.equal(result.status, 0, `${requested ?? "unset"}\n${result.stderr}`);
    if (requested === "npm@13.0.0") {
      assert.equal(readFileSync(installedPin, "utf8").trim(), "13.0.0");
      assert.equal(
        readFileSync(pathFile, "utf8").trim(),
        join(run, "package-manager/node_modules/.bin"),
      );
    } else {
      assert.equal(readFileSync(installedPin, "utf8").trim(), "12.2.0");
      assert.equal(existsSync(pathFile), false);
    }
  }
});
