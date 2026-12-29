import { readArray, readRecord, string } from "../scripts/common.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../scripts/ci.mjs", import.meta.url));
await test("static selects only a different, exact npm pin before installing and checking the extension", (t) => {
  const workflow = readFileSync(
    new URL("../.github/workflows/pi-compatibility.yml", import.meta.url),
    "utf8",
  );
  const job = workflow.split("\n  static:\n")[1]?.split(/\n  \w[^ ]*:\n/)[0];
  assert.ok(job !== undefined);
  const selection = job.match(
    /- name: Select the extension's npm version\n        run: \|\n((?:          .*\n)+)/,
  );
  assert.ok(selection && selection[1] !== undefined);
  assert.match(
    job.slice(selection.index),
    /- run: npm ci --ignore-scripts[\s\S]+- run: npm run check:static/,
  );

  const cwd = mkdtempSync(join(tmpdir(), "static-npm-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "extension"));
  const path = join(cwd, "github-path");
  const script = `npm() { if [[ $1 == --version ]]; then echo 11.0.0; else echo "$@"; fi; }\n${selection[1]}`;
  for (const packageManager of [
    undefined,
    "pnpm@10.0.0",
    "npm@latest",
    "npm@01.2.3",
    "npm@1.2.3\n",
    "npm@11.0.0",
    "npm@12.2.0",
  ]) {
    writeFileSync(join(cwd, "extension/package.json"), JSON.stringify({ packageManager }));
    writeFileSync(path, "");
    const output = execFileSync("bash", ["-e", "-c", script], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: cwd, GITHUB_PATH: path },
    });
    const install = packageManager === "npm@12.2.0";
    assert.equal(
      output,
      install
        ? `install --prefix ${cwd}/package-manager --no-save --ignore-scripts npm@12.2.0\n`
        : "",
    );
    assert.equal(
      readFileSync(path, "utf8"),
      install ? `${cwd}/package-manager/node_modules/.bin\n` : "",
    );
  }
});

await test("fork-package cache keys hash every pack-fork script input instead of the workflow revision", () => {
  const source = readFileSync(new URL("../scripts/pack-fork.mjs", import.meta.url), "utf8");
  const imports = [...source.matchAll(/from "(\.[^"]+)"/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
  assert.ok(imports.includes("./common.mjs"));
  for (const workflow of ["pi-compatibility.yml", "npm-release-prepare.yml"]) {
    const text = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), "utf8");
    const key = text.match(/^\s+key: (pi-fork-[^\n]+)$/m)?.[1];
    assert.ok(key !== undefined && key !== "");
    assert.doesNotMatch(key, /automation-ref|workflow_sha/);
    for (const input of [
      "automation/package.json",
      "automation/scripts/pack-fork.mjs",
      ...imports.map((path) => `automation/scripts/${path.slice(2)}`),
    ]) {
      assert.ok(key.includes(input), `${workflow} cache key must hash ${input}`);
    }
  }
});

await test("prune-fork-host removes only its own fork-host artifact in parallel once fork lanes succeed without delaying compatibility or elevating permissions", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/pi-compatibility.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(workflow, /^\s*actions:\s*write\b/m);
  const forkPackage = workflow.split("\n  fork-package:\n")[1]?.split(/\n  \w[^ ]*:\n/)[0];
  assert.ok(forkPackage !== undefined);
  assert.match(
    forkPackage,
    /name:\s+fork-host-\$\{\{\s*needs\.resolve\.outputs\.fork-ref\s*\}\}[\s\S]+retention-days:\s+1\b/,
  );
  const compatibility = workflow.split("\n  compatibility:\n")[1]?.split(/\n  \w[^ ]*:\n/)[0];
  assert.ok(compatibility !== undefined);
  assert.doesNotMatch(compatibility, /delete-artifact/);
  const prune = workflow.split("\n  prune-fork-host:\n")[1]?.split(/\n  \w[^ ]*:\n/)[0];
  assert.ok(prune !== undefined);
  assert.doesNotMatch(prune, /^\s*permissions:/m);
  assert.match(prune, /^\s+needs:\s+\[resolve, fork-package, qualify-fork\]$/m);
  assert.match(prune, /^\s+runs-on:\s+\*linux-runner$/m);
  assert.match(prune, /uses:\s+geekyeggo\/delete-artifact@[a-f0-9]{40}\b/);
  assert.match(prune, /^\s+continue-on-error:\s+true$/m);
  assert.match(prune, /^\s+name:\s+fork-host-\$\{\{\s*needs\.resolve\.outputs\.fork-ref\s*\}\}$/m);
  assert.match(prune, /^\s+failOnError:\s+false$/m);
  assert.match(
    prune.replaceAll(/\s+/g, " "),
    /if: >- \$\{\{ !cancelled\(\) && inputs\.fork-artifact == '' && needs\.fork-package\.result == 'success' && needs\.qualify-fork\.result == 'success' && \(/,
  );
});

const gate = {
  SCOPE: "success",
  HOSTS: "success",
  TESTS: "success",
  CONFIGURATION: "success",
  FLEET_REQUIRED: "true",
  FLEET_REPOSITORY: "all",
  FLEET: "success",
};

/** @param {import("node:test").TestContext} t */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-ci-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "CI fixture",
    GIT_AUTHOR_EMAIL: "ci@example.invalid",
    GIT_COMMITTER_NAME: "CI fixture",
    GIT_COMMITTER_EMAIL: "ci@example.invalid",
  };
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  /** @param {string} path @param {unknown} content */
  const write = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(
      join(root, path),
      typeof content === "string" ? content : `${JSON.stringify(content)}\n`,
    );
  };
  const manifest = {
    name: "automation",
    version: "1.0.0",
    private: true,
    type: "module",
    packageManager: "npm@12.2.0",
    scripts: {
      test: "node --test",
      "check:renovate": "renovate-config-validator --strict",
      qualify: "node scripts/qualify.mjs",
    },
    engines: { node: "^24.24.0 || ^26.15.0" },
    devDependencies: { renovate: "1.0.0" },
    allowScripts: { re2: true },
  };
  const lock = {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: manifest.name,
        version: manifest.version,
        engines: manifest.engines,
        devDependencies: { ...manifest.devDependencies },
      },
      "node_modules/renovate": {
        version: "1.0.0",
        dev: true,
        dependencies: { validator: "1.0.0" },
      },
      "node_modules/validator": { version: "1.0.0", dev: true },
    },
  };
  const baseFleet = [
    { repo: "pi-fitch-kit", kind: "extension", nodes: ["26"] },
    {
      repo: "pi-zai-mcp",
      kind: "extension",
      npmPackage: "pi-zai-mcp",
      npmRelease: "automatic",
      releaseQualification: true,
      nodes: ["26"],
    },
  ];
  const commit = () => {
    git("add", ".");
    git("-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init", "--quiet");
  write("package.json", manifest);
  write("package-lock.json", lock);
  write("fleet.json", baseFleet);
  write("scripts/qualify.mjs", "runtime\n");
  const base = commit();
  /** @param {string[]} args @param {NodeJS.ProcessEnv} [environment] */
  const invoke = (args, environment = {}) => {
    const output = join(root, ".git", "ci-output");
    const summary = join(root, ".git", "ci-summary");
    rmSync(output, { force: true });
    rmSync(summary, { force: true });
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...env,
        ...Object.fromEntries([...Object.keys(gate), "EVENT"].map((name) => [name, ""])),
        ...environment,
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    return {
      ...result,
      output: existsSync(output) ? readFileSync(output, "utf8") : "",
      summary: existsSync(summary) ? readFileSync(summary, "utf8") : "",
    };
  };
  /** @param {string} head */
  const scope = (head, event = "pull_request", before = base) =>
    invoke(["scope", "--event", event, "--base", before, "--head", head]);
  return { root, manifest, lock, baseFleet, git, write, commit, base, invoke, scope };
}

/** @param {ReturnType<ReturnType<typeof fixture>["invoke"]>} result @param {boolean} required */
function planned(result, required, repository = required ? "all" : "") {
  assert.equal(result.status, 0, result.stderr);
  const plan = readRecord(JSON.parse(result.stdout));
  const reason = string(plan.reason);
  assert.equal(plan.fleetRequired, required);
  assert.equal(plan.fleetRepository, repository);
  assert.equal(result.output, `fleet-required=${required}\nfleet-repository=${repository}\n`);
  assert.match(result.summary, new RegExp(`Fleet required: \\*\\*${required}\\*\\*`));
  assert.ok(
    result.summary.includes(reason),
    "The job summary must carry the rule that decided the scope",
  );
  return { reason, files: readArray(plan.files).map((file) => string(file)) };
}

await test("non-compatibility changes intentionally skip the fleet through the real CLI", (t) => {
  const f = fixture(t);
  const files = [
    "AGENTS.md",
    "README.md",
    "docs/guide with\nnewline.md",
    ".github/readme/qualification.svg",
    "renovate.json",
    "pi-extensions.json",
    ".oxlintrc.json",
    ".github/workflows/baseline.yml",
    "scripts/check-baseline.mjs",
    "scripts/check-quality.mjs",
    "scripts/oxlint-ts-comments.mjs",
    "scripts/npm-version.mjs",
    "scripts/npm-release.mjs",
    ".github/workflows/npm-release-bump.yml",
    ".github/workflows/npm-release-coverage.yml",
    "scripts/release-coverage.mjs",
    ".github/workflows/npm-release.yml",
    ".github/workflows/pi-canary.yml",
    "test/hosts.test.mjs",
    "test/ci.test.mjs",
  ];
  for (const path of files) {
    f.write(path, "changed\n");
  }
  const head = f.commit();
  for (const event of ["pull_request", "push"]) {
    assert.deepEqual(planned(f.scope(head, event), false).files.sort(), files.sort());
  }
  // A manual run must never inherit the fast path, even without comparison refs.
  planned(f.invoke(["scope", "--event", "workflow_dispatch"]), true, "all");
});

await test("compatibility harness scripts, workflows, manifests and unknown paths require the full fleet", async (t) => {
  for (const path of [
    "package.json",
    "package-lock.json",
    "scripts/qualify.mjs",
    "scripts/cli-probe.mjs",
    "scripts/observer/observe.ts",
    "scripts/observer/probe-model.mjs",
    "scripts/npm-package.mjs",
    "scripts/release-fetch.mjs",
    "scripts/hosts.mjs",
    "scripts/official-release.mjs",
    "scripts/pack-fork.mjs",
    "scripts/resolve-hosts.mjs",
    "scripts/resolve-matrix.mjs",
    "scripts/select-development-host.mjs",
    "scripts/common.mjs",
    "scripts/setup-linux-dns.sh",
    "scripts/install-baseline-tools.sh",
    ".github/actions/setup-linux-dns/action.yml",
    ".github/workflows/pi-compatibility.yml",
    ".github/workflows/resolve-hosts.yml",
    "scripts/future.mjs",
    ".github/workflows/future.yml",
    "future.config",
    "unknown\nREADME.md",
  ]) {
    await t.test(path, (subtest) => {
      const f = fixture(subtest);
      f.write("README.md", "docs also changed\n");
      f.write(path, "runtime change\n");
      assert.ok(
        planned(f.scope(f.commit()), true, "all").reason.includes(JSON.stringify(path)),
        "The reason must name the path that required the fleet",
      );
    });
  }
});

await test("CI wiring changes select the single-repository smoke and fail closed if smoke entry is absent", (t) => {
  for (const path of [".github/workflows/ci.yml", "scripts/ci.mjs"]) {
    const f = fixture(t);
    f.write(path, "ci wiring change\n");
    planned(f.scope(f.commit()), true, "fitchmultz/pi-fitch-kit");
  }
  const missingSmoke = fixture(t);
  missingSmoke.write("fleet.json", [{ repo: "pi-zai-mcp", kind: "extension", nodes: ["26"] }]);
  const baseWithoutSmoke = missingSmoke.commit();
  missingSmoke.write("scripts/ci.mjs", "ci wiring change\n");
  planned(missingSmoke.scope(missingSmoke.commit(), "pull_request", baseWithoutSmoke), true, "all");
});

await test("fleet.json changes target only entries whose compatibility configuration changed", (t) => {
  const releaseOnly = fixture(t);
  releaseOnly.write("fleet.json", [
    releaseOnly.baseFleet[0],
    { ...releaseOnly.baseFleet[1], releaseQualification: false },
  ]);
  planned(releaseOnly.scope(releaseOnly.commit()), false, "");

  const removedOnly = fixture(t);
  removedOnly.write("fleet.json", [removedOnly.baseFleet[0]]);
  planned(removedOnly.scope(removedOnly.commit()), false, "");

  const oneRepo = fixture(t);
  oneRepo.write("fleet.json", [
    oneRepo.baseFleet[0],
    { ...oneRepo.baseFleet[1], extraPlatforms: ["macos-latest"] },
  ]);
  planned(oneRepo.scope(oneRepo.commit()), true, "fitchmultz/pi-zai-mcp");

  const staticOnly = fixture(t);
  staticOnly.write("fleet.json", [
    staticOnly.baseFleet[0],
    { ...staticOnly.baseFleet[1], staticOs: "macos-latest" },
  ]);
  planned(staticOnly.scope(staticOnly.commit()), true, "fitchmultz/pi-zai-mcp");

  const twoRepos = fixture(t);
  twoRepos.write("fleet.json", [
    { ...twoRepos.baseFleet[0], contractTimeoutMs: { linux: 1000 } },
    twoRepos.baseFleet[1],
    { repo: "pi-oracle", kind: "extension", nodes: ["26"] },
  ]);
  planned(twoRepos.scope(twoRepos.commit()), true, "fitchmultz/pi-fitch-kit,fitchmultz/pi-oracle");

  const malformed = fixture(t);
  malformed.write("fleet.json", "{not-json\n");
  planned(malformed.scope(malformed.commit()), true, "all");
});

await test("deletions and runtime renames into documentation or tests cannot hide a compatibility change", async (t) => {
  for (const target of [null, "docs/moved.md", "test/moved.test.mjs"]) {
    await t.test(target ?? "delete", (subtest) => {
      const f = fixture(subtest);
      if (target !== null) {
        mkdirSync(dirname(join(f.root, target)), { recursive: true });
        renameSync(join(f.root, "scripts/qualify.mjs"), join(f.root, target));
      } else {
        rmSync(join(f.root, "scripts/qualify.mjs"));
      }
      const plan = planned(f.scope(f.commit()), true, "all");
      assert.ok(plan.files.includes("scripts/qualify.mjs"));
    });
  }
});

await test("PR merge-base scope excludes base-only changes while a multi-commit push includes runtime changes", (t) => {
  const f = fixture(t);
  f.write("scripts/qualify.mjs", "base advanced\n");
  const advancedBase = f.commit();
  f.git("checkout", "--quiet", "--detach", f.base);
  f.write("README.md", "PR docs\n");
  const docsHead = f.commit();
  planned(f.scope(docsHead, "pull_request", advancedBase), false);
  f.write("scripts/qualify.mjs", "pushed runtime\n");
  f.commit();
  f.write("docs/guide.md", "last push commit is docs\n");
  planned(f.scope(f.commit(), "push"), true, "all");
});

await test("invalid events and unavailable or noncommit refs never emit a fast-path decision", (t) => {
  const f = fixture(t);
  planned(f.scope(f.base), true, "all");
  const blob = f.git("rev-parse", "HEAD:package.json");
  for (const args of [
    ["scope", "--event", "schedule"],
    ["scope", "--event", "pull_request", "--head", f.base],
    ["scope", "--event", "push", "--base", "0".repeat(40), "--head", f.base],
    ["scope", "--event", "push", "--base", blob, "--head", f.base],
    ["scope", "--event", "push", "--base", "--all", "--head", f.base],
    ["scope", "--event", "push", "--base", f.base, "--head", "f".repeat(40)],
  ]) {
    const result = f.invoke(args);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.output, "");
  }
});

await test("automation requires every cheap check and only permits an explicit intentional fleet skip", (t) => {
  const f = fixture(t);
  for (const environment of [
    gate,
    { ...gate, FLEET_REPOSITORY: "fitchmultz/pi-fitch-kit" },
    { ...gate, FLEET_REQUIRED: "false", FLEET_REPOSITORY: "" },
    { ...gate, FLEET_REQUIRED: "false", FLEET_REPOSITORY: "", FLEET: "skipped" },
  ]) {
    const result = f.invoke(["check"], environment);
    assert.equal(result.status, 0, result.stderr);
    const qualification =
      environment.FLEET_REPOSITORY === "fitchmultz/pi-fitch-kit"
        ? /targeted fleet qualification \(fitchmultz\/pi-fitch-kit\)/
        : /full fleet qualification/;
    assert.match(
      result.summary,
      environment.FLEET === "skipped" ? /not fleet qualification/ : qualification,
    );
  }
  assert.equal(
    f.invoke(["check"], {
      ...gate,
      FLEET_REQUIRED: "false",
      FLEET_REPOSITORY: "all",
      FLEET: "skipped",
    }).status,
    1,
  );
  for (const name of ["SCOPE", "HOSTS", "TESTS", "CONFIGURATION"]) {
    for (const state of ["", "failure", "cancelled", "skipped", "unknown"]) {
      const result = f.invoke(["check"], {
        ...gate,
        [name]: state,
        FLEET_REQUIRED: "false",
        FLEET_REPOSITORY: "",
        FLEET: "skipped",
      });
      assert.equal(result.status, 1, `${name}=${state}: ${result.stdout}`);
    }
  }
  for (const required of ["true", "false"]) {
    const repository = required === "true" ? "all" : "";
    for (const fleet of ["skipped", "failure", "cancelled", "", "unknown"]) {
      if (fleet === "skipped" && required === "false") {
        continue;
      }
      const result = f.invoke(["check"], {
        ...gate,
        FLEET_REQUIRED: required,
        FLEET_REPOSITORY: repository,
        FLEET: fleet,
      });
      assert.equal(result.status, 1, `required=${required}, fleet=${fleet}: ${result.stdout}`);
      assert.equal(result.summary, "");
    }
  }
  for (const required of ["", "unknown", "False", "0"]) {
    assert.equal(
      f.invoke(["check"], { ...gate, FLEET_REQUIRED: required }).status,
      1,
      `Unknown scope flag ${required} must fail even with a successful fleet`,
    );
  }
  assert.equal(f.invoke(["check"]).status, 1, "Missing environment must fail");
});

await test("a main push intentionally skips the fleet its pull request already qualified", (t) => {
  const f = fixture(t);
  const result = f.invoke(["check"], { ...gate, FLEET: "skipped", EVENT: "push" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.summary, /main push/);
  assert.match(result.summary, /daily canary/);
  for (const event of ["pull_request", "workflow_dispatch", "schedule", ""]) {
    assert.equal(
      f.invoke(["check"], { ...gate, FLEET: "skipped", EVENT: event }).status,
      1,
      `event=${event === "" ? "(none)" : event}`,
    );
  }
});
