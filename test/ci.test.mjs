import {
  ciWiringPath,
  fullFleetPath,
  linuxOnlyFleetPaths,
  nonFleetExact,
  nonFleetPath,
} from "../scripts/ci.mjs";
import { readArray, readRecord, string } from "../scripts/validation.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../scripts/ci.mjs", import.meta.url));
const automation = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const compatibility = readFileSync(
  new URL("../.github/workflows/pi-compatibility.yml", import.meta.url),
  "utf8",
);
const releasePreparation = readFileSync(
  new URL("../.github/workflows/npm-release-prepare.yml", import.meta.url),
  "utf8",
);
/** @param {string} name */
function compatibilityJob(name) {
  const job = compatibility.split(`\n  ${name}:\n`)[1]?.split(/\n  \w[^ ]*:\n/)[0];
  assert.ok(job !== undefined);
  return job;
}

await test("static selects only a different, exact npm pin before installing and checking the extension", (t) => {
  const job = compatibilityJob("static");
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
        ? `install --prefer-offline --prefix ${cwd}/package-manager --no-save --ignore-scripts npm@12.2.0\n`
        : "",
    );
    assert.equal(
      readFileSync(path, "utf8"),
      install ? `${cwd}/package-manager/node_modules/.bin\n` : "",
    );
  }
});

await test("fork-package cache keys hash every pack-fork script input instead of the workflow revision", () => {
  const queue = ["./pack-fork.mjs"];
  /** @type {Set<string>} */
  const seen = new Set(queue);
  for (const specifier of queue) {
    const source = readFileSync(
      new URL(`../scripts/${specifier.slice(2)}`, import.meta.url),
      "utf8",
    );
    for (const match of source.matchAll(/from "(\.[^"]+)"/g)) {
      const target = match[1];
      if (target !== undefined && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  const imports = [...seen].filter((path) => path !== "./pack-fork.mjs").sort();
  assert.deepEqual(imports, [
    "./fleet.mjs",
    "./json-io.mjs",
    "./npm-registry.mjs",
    "./process.mjs",
    "./validation.mjs",
    "./workspace.mjs",
  ]);
  const scripts = [
    "checkout-fork-temp.sh",
    "pack-fork.mjs",
    ...imports.map((path) => path.slice(2)),
  ];
  for (const workflow of [compatibility, releasePreparation]) {
    const key = workflow.match(/^\s+key: (pi-fork-v2-[^\n]+)$/m)?.[1];
    assert.ok(key !== undefined && key !== "");
    assert.doesNotMatch(key, /automation-ref|workflow_sha/);
    assert.ok(key.includes("automation/package.json"));
    assert.ok(key.includes(".pi-fork-cache-inputs/**"));
    assert.match(
      workflow,
      /id: package-cache\n        env:\n          SCRIPTS_ROOT: \*workflow-scripts-root/,
    );
    for (const file of scripts) {
      assert.ok(workflow.includes(`            /scripts/${file}\n`));
      assert.ok(
        key.includes(`format('{0}/scripts/${file}', env.SCRIPTS_ROOT)`),
        `Fork cache key must hash ${file} from the same checkout as the build`,
      );
    }
  }
});

await test("fork-package only restores npm tarballs when the packaged host cache misses", () => {
  const job = compatibilityJob("fork-package");
  const cacheGate = "if: steps.package-cache.outputs.cache-hit != 'true'";
  assert.doesNotMatch(job, /^\s+cache:/m);
  assert.ok(job.indexOf("id: package-cache") < job.indexOf(cacheGate));
  assert.match(
    job,
    /- name: Cache npm tarballs only when rebuilding the fork\n        if: steps\.package-cache\.outputs\.cache-hit != 'true'\n        uses: actions\/cache@[a-f0-9]{40}[^\n]*\n        with:\n          path: \.npm-fork-cache\/_cacache\n/,
  );
});

await test("fork checkout uses runner temp even from a .github workspace, and checks the resolved temp path", async (t) => {
  const pack = compatibilityJob("fork-package");
  const invocation = 'bash "$SCRIPTS_ROOT/scripts/checkout-fork-temp.sh"';
  assert.ok(pack.includes(`run: &checkout-fork ${invocation} checkout "$FORK_REF"`));
  assert.ok(releasePreparation.includes(`run: ${invocation} checkout "$FORK_REF"`));
  for (const workflow of [pack, releasePreparation]) {
    assert.ok(workflow.includes(`run: ${invocation} stage-cache-inputs`));
    assert.match(
      workflow,
      /SCRIPTS_ROOT: \*workflow-scripts-root\n        run: (?:&build-fork )?\|\n(?: {10}.*\n)* {10}node "\$GITHUB_WORKSPACE\/\$SCRIPTS_ROOT\/scripts\/pack-fork\.mjs"/,
    );
  }
  const helper = fileURLToPath(new URL("../scripts/checkout-fork-temp.sh", import.meta.url));
  const f = fixture(t);
  f.write("packages/ai/catalog/sources.snapshot.json.br", "catalog");
  const ref = f.commit();
  f.git("branch", "pinned", ref);
  f.write("README.md", "newer commit");
  f.commit();
  const workspace = join(f.root, ".github/.github");
  const cleanTemp = join(f.root, "runner-temp");
  const brokenTemp = join(workspace, "runner-temp");
  const mixedCaseTemp = join(f.root, "mixed-case/.GitHub/runner-temp");
  const alias = join(f.root, "temp-link");
  mkdirSync(cleanTemp);
  mkdirSync(brokenTemp, { recursive: true });
  mkdirSync(mixedCaseTemp, { recursive: true });
  symlinkSync(mixedCaseTemp, alias);
  /** @param {string} runnerTemp */
  const runCheckout = (runnerTemp) =>
    spawnSync("bash", [helper, "checkout", ref], {
      cwd: workspace,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_WORKSPACE: workspace,
        RUNNER_TEMP: runnerTemp,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: `url.${pathToFileURL(f.root).href}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/fitchmultz/pi.git",
      },
    });
  const clean = runCheckout(cleanTemp);
  assert.equal(clean.status, 0, clean.stderr);
  const checkoutDir = join(cleanTemp, "pi-fork-build");
  assert.equal(f.git("-C", checkoutDir, "rev-parse", "HEAD"), ref);
  assert.equal(existsSync(join(workspace, "fork")), false);
  await t.test("rejects .git ancestors regardless of case or symlink spelling", () => {
    for (const path of [brokenTemp, mixedCaseTemp, alias]) {
      const rejected = runCheckout(path);
      assert.equal(rejected.status, 1, path);
      assert.match(rejected.stderr, /has a \.git\* ancestor/);
      assert.equal(existsSync(join(path, "pi-fork-build")), false);
    }
  });

  f.write("runner-temp/pi-fork-build/packages/ai/src/providers/data/models.json", {});
  f.write("runner-temp/pi-fork-build/packages/ai/src/providers/data/.manifest.json", {});
  const stage = () =>
    execFileSync("bash", [helper, "stage-cache-inputs"], {
      cwd: workspace,
      env: { ...process.env, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: cleanTemp },
    });
  stage();
  const staged = join(workspace, ".pi-fork-cache-inputs");
  assert.deepEqual(
    readFileSync(join(staged, "package-lock.json")),
    readFileSync(join(checkoutDir, "package-lock.json")),
  );
  assert.equal(readFileSync(join(staged, "sources.snapshot.json.br"), "utf8"), "catalog");
  assert.deepEqual(readdirSync(join(staged, "model-data")), ["models.json"]);

  await t.test("discards cache inputs left by an earlier checkout", () => {
    rmSync(join(checkoutDir, "packages/ai/src/providers/data/models.json"));
    stage();
    assert.deepEqual(readdirSync(join(staged, "model-data")), []);
  });
  await t.test("allows a pinned checkout without a catalog snapshot", () => {
    rmSync(join(checkoutDir, "packages/ai/catalog/sources.snapshot.json.br"));
    stage();
    assert.deepEqual(readdirSync(staged).sort(), ["model-data", "package-lock.json"]);
  });
});

await test("private fork lanes checkout the resolved fork and run the shared offline build instead of downloading it", () => {
  const pack = compatibilityJob("fork-package");
  const lane = compatibilityJob("qualify-official");
  const fork = compatibilityJob("qualify-fork");
  assert.match(fork, /steps: \*lane-steps/);
  assert.ok(
    fork.includes(
      "((inputs.fork-artifact != '' || github.event.repository.private == true) && needs.fork-package.result == 'skipped')",
    ),
  );
  assert.ok(
    lane.includes(
      "if: matrix.host == 'fork' && (inputs.fork-artifact != '' || toJSON(github.event.repository.private) == 'false')",
    ),
  );
  assert.ok(
    lane.includes(
      "if: &private-local-fork matrix.host == 'fork' && inputs.fork-artifact == '' && toJSON(github.event.repository.private) == 'true'",
    ),
  );
  assert.match(
    lane,
    /- name: Check out the pinned fork in runner temp for local qualification\n[^\n]*\n        env:\n          FORK_REF: \$\{\{ needs\.resolve\.outputs\.fork-ref \}\}\n          SCRIPTS_ROOT: \*workflow-scripts-root\n        run: \*checkout-fork\n/,
  );
  assert.match(
    lane,
    /if: \*private-local-fork\n        working-directory: \*fork-build-dir\n        env:\n          FORK_REF: \$\{\{ needs\.resolve\.outputs\.fork-ref \}\}\n          SOURCE_ARTIFACT: \$\{\{ inputs\.fork-source-artifact \}\}\n          PI_OFFLINE: '1'\n          PI_TELEMETRY: '0'\n          SCRIPTS_ROOT: \*workflow-scripts-root\n        run: \*build-fork\n/,
  );

  const script = pack.match(/run: &build-fork \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(script !== undefined);
  const ref = "d".repeat(40);
  const build = `npm() { printf 'npm %s\\n' "$*"; }
node() { printf 'node %s\\n' "$*"; }
git() { printf 'git %s\\n' "$*"; }
${script}`;
  for (const { SOURCE_ARTIFACT, SCRIPTS_ROOT } of [
    { SOURCE_ARTIFACT: "", SCRIPTS_ROOT: "automation" },
    { SOURCE_ARTIFACT: "native-source", SCRIPTS_ROOT: "workflow-source" },
  ]) {
    const output = execFileSync("bash", ["-e", "-c", build], {
      encoding: "utf8",
      env: {
        ...process.env,
        SOURCE_ARTIFACT,
        RUNNER_TEMP: "/runner",
        GITHUB_WORKSPACE: "/work/.github/.github",
        FORK_REF: ref,
        SCRIPTS_ROOT,
      },
    });
    assert.deepEqual(output.trimEnd().split("\n"), [
      "npm ci --ignore-scripts --no-audit",
      ...(SOURCE_ARTIFACT === ""
        ? ["npm --prefix packages/ai run hydrate-model-data -- --from-snapshot"]
        : []),
      "npm run build:offline",
      `node /work/.github/.github/${SCRIPTS_ROOT}/scripts/pack-fork.mjs . /runner/fork-package ${ref}`,
      "git diff --exit-code",
    ]);
  }
});

await test("private fork lanes verify and restore native source before building", (t) => {
  const pack = compatibilityJob("fork-package");
  const lane = compatibilityJob("qualify-official");
  assert.match(
    pack,
    /with: &fork-source-artifact\n          name: \$\{\{ inputs\.fork-source-artifact \}\}\n          path: \$\{\{ runner\.temp \}\}\/pi-fork-build\/\.artifacts/,
  );
  assert.match(
    lane,
    /uses: actions\/download-artifact@[a-f0-9]{40}[^\n]*\n        if: &private-fork-source matrix.host == 'fork' && inputs.fork-artifact == '' && toJSON\(github.event.repository.private\) == 'true' && inputs.fork-source-artifact != ''\n        with: \*fork-source-artifact/,
  );
  assert.match(
    lane,
    /if: \*private-fork-source\n        working-directory: \*fork-build-dir\n        run: \*restore-fork-source\n      - name: Build the pinned fork locally/,
  );
  const restore = pack.match(/run: &restore-fork-source \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(restore !== undefined);
  const f = fixture(t);
  const source = "native model data\n";
  f.write("snapshot/models.json", source);
  f.write(".artifacts/source.commit", `${"f".repeat(40)}\n`);
  execFileSync("tar", ["-czf", ".artifacts/source.tar.gz", "snapshot/models.json"], {
    cwd: f.root,
  });
  const output = join(f.root, "models.json");
  assert.equal(spawnSync("bash", ["-e", "-c", restore], { cwd: f.root }).status, 1);
  assert.equal(existsSync(output), false);
  f.write(".artifacts/source.commit", `${f.base}\n`);
  assert.equal(spawnSync("bash", ["-e", "-c", restore], { cwd: f.root }).status, 0);
  assert.equal(readFileSync(output, "utf8"), source);
});

await test("ordinary private compatibility runs cannot upload to GitHub artifact storage", () => {
  const publicOnly = "toJSON(github.event.repository.private) == 'false'";
  const pack = compatibilityJob("fork-package");
  const aggregate = compatibilityJob("compatibility");
  const packCondition = pack.split("runs-on:")[0]?.replaceAll(/\s+/g, " ");
  assert.equal(packCondition?.includes(`&& ${publicOnly} }}`), true);
  assert.ok(pack.includes(`if: ${publicOnly}\n        with:\n          name: fork-host-`));
  assert.ok(
    compatibilityJob("qualify-official").includes(
      `if: \${{ !cancelled() && (inputs.check-published || ${publicOnly}) }}\n        with:\n          name: qualification-`,
    ),
  );
  assert.match(
    compatibilityJob("static"),
    /uses: actions\/upload-artifact@[a-f0-9]{40}[^\n]*\n        if: \$\{\{ !cancelled\(\) && inputs\.check-published \}\}/,
  );
  assert.ok(
    aggregate
      .replaceAll(/\s+/g, " ")
      .includes(
        `github.event_name == 'pull_request' && inputs.repository == '' && ${publicOnly} &&`,
      ),
  );
  assert.ok(
    aggregate.includes(
      `if: \${{ !cancelled() && steps.receipt.outcome == 'success' && ${publicOnly} }}\n        with:\n          name: qualification-receipt`,
    ),
  );
});

await test("the actual compatibility gate requires resolution and every intended lane", () => {
  const job = compatibilityJob("compatibility");
  assert.ok(
    job.includes("PRIVATE: ${{ github.event.repository.private == true && 'true' || 'false' }}"),
  );
  const script = job.match(/\n        run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(script !== undefined);
  const run = {
    RESOLVE: "success",
    STATIC: "skipped",
    STATIC_REQUIRED: "false",
    OFFICIAL: "success",
    OFFICIAL_REQUIRED: "true",
    FORK_REQUIRED: "true",
    QUALIFY_FORK: "success",
    FORK: "skipped",
    FORK_ARTIFACT: "",
    PRIVATE: "true",
  };
  /** @type {[NodeJS.ProcessEnv, string?][]} */
  const cases = [
    [{}],
    [{ RESOLVE: "failure" }, "failure = success"],
    [{ RESOLVE: "skipped" }, "skipped = success"],
    [{ OFFICIAL: "failure" }, "failure = success"],
    [{ OFFICIAL: "skipped" }, "skipped = success"],
    [{ OFFICIAL_REQUIRED: "false" }, "success = skipped"],
    [{ OFFICIAL_REQUIRED: "false", OFFICIAL: "skipped" }],
    [{ QUALIFY_FORK: "failure" }, "failure = success"],
    [{ QUALIFY_FORK: "skipped" }, "skipped = success"],
    [{ STATIC_REQUIRED: "true" }, "skipped = success"],
    [{ STATIC_REQUIRED: "true", STATIC: "failure" }, "failure = success"],
    [{ STATIC_REQUIRED: "true", STATIC: "success" }],
    [{ STATIC: "success" }, "success = skipped"],
    [{ FORK: "success" }, "success = skipped"],
    [{ PRIVATE: "false" }, "skipped = success"],
    [{ PRIVATE: "false", FORK: "success" }],
    [{ PRIVATE: "false", FORK_ARTIFACT: "supplied-fork" }],
    [{ PRIVATE: "false", FORK_ARTIFACT: "supplied-fork", FORK: "success" }, "success = skipped"],
    [{ FORK_REQUIRED: "false", QUALIFY_FORK: "success" }, "success = skipped"],
    [{ FORK_REQUIRED: "false", QUALIFY_FORK: "skipped" }],
  ];
  for (const [overrides, failure] of cases) {
    /** @type {import("node:child_process").SpawnSyncReturns<string>} */
    const result = spawnSync("bash", ["-ex", "-c", script], {
      encoding: "utf8",
      env: { ...process.env, ...run, ...overrides },
    });
    const context = `${JSON.stringify(overrides)}:\n${result.stderr}`;
    assert.equal(result.status, failure === undefined ? 0 : 1, context);
    if (failure !== undefined) {
      assert.ok(result.stderr.endsWith(`+ test ${failure}\n`), context);
    }
  }
});

await test("the real Git inventory keeps qualification dependencies out of the path fast paths", () => {
  const root = new URL("../", import.meta.url);
  const tracked = new Set(
    execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
      .split("\0")
      .filter(Boolean),
  );
  const resolveHosts = readFileSync(new URL(".github/workflows/resolve-hosts.yml", root), "utf8");
  for (const path of [...nonFleetExact, ...linuxOnlyFleetPaths]) {
    assert.ok(tracked.has(path), `Scope policy lists an untracked path: ${path}`);
  }
  for (const path of nonFleetExact) {
    assert.ok(!linuxOnlyFleetPaths.has(path), `Conflicting scope policy for ${path}`);
    assert.ok(!compatibility.includes(path), `pi-compatibility.yml references ${path}`);
    assert.ok(!resolveHosts.includes(path), `resolve-hosts.yml references ${path}`);
  }
  for (const path of tracked) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || !(fullFleetPath(path) || ciWiringPath(path))) {
      continue;
    }
    const source = readFileSync(new URL(path, root), "utf8");
    for (const [, specifier] of source.matchAll(
      /\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)["'](\.{1,2}\/[^"']+)["']/g,
    )) {
      assert.ok(specifier !== undefined);
      const imported = join(dirname(path), specifier);
      assert.ok(
        !nonFleetPath(imported) && !linuxOnlyFleetPaths.has(imported),
        `${path} depends on ${imported}, which has a path fast path`,
      );
    }
  }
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

/** @param {ReturnType<ReturnType<typeof fixture>["invoke"]>} result @param {boolean} required @param {string} [repository] @param {"all" | "fleet-pr" | "linux"} [platforms] */
function planned(result, required, repository = required ? "all" : "", platforms = "linux") {
  assert.equal(result.status, 0, result.stderr);
  const plan = readRecord(JSON.parse(result.stdout));
  const reason = string(plan["reason"]);
  assert.equal(plan["fleetRequired"], required);
  assert.equal(plan["fleetRepository"], repository);
  assert.equal(plan["fleetPlatforms"], platforms);
  assert.equal(
    result.output,
    `fleet-required=${required}\nfleet-repository=${repository}\nfleet-platforms=${platforms}\n`,
  );
  assert.match(result.summary, new RegExp(`Fleet required: \\*\\*${required}\\*\\*`));
  const runnerScope = {
    all: "all configured platforms",
    "fleet-pr": "Linux and primary macOS lanes",
    linux: "Linux only",
  };
  if (repository !== "") {
    assert.ok(result.summary.includes(`(\`${repository}\`; ${runnerScope[platforms]})`));
  }
  assert.ok(
    result.summary.includes(reason),
    "The job summary must carry the rule that decided the scope",
  );
  return { reason, files: readArray(plan["files"]).map((file) => string(file)) };
}

await test("Automation CI installs only a different exact npm pin, with package scripts disabled", (t) => {
  const selection = automation.match(/run: &reviewed-npm \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(selection !== undefined);
  assert.match(automation, /\n  configuration:\n[\s\S]+?- run: \*reviewed-npm\n/);
  const f = fixture(t);
  const script = `npm() {
    if [[ "$1" == --version ]]; then echo 12.2.0
    else printf '%s\\n' "$npm_config_ignore_scripts: $*"
    fi
  }\n${selection.replaceAll(/^ {10}/gm, "")}`;
  for (const packageManager of [
    undefined,
    "pnpm@12.2.0",
    "npm@latest",
    "npm@01.2.3",
    "npm@12.2.0\n",
    "npm@12.2.0",
    "npm@13.0.0",
  ]) {
    f.write("package.json", { packageManager });
    const { status, stdout, stderr } = spawnSync("bash", ["-e", "-c", script], {
      cwd: f.root,
      encoding: "utf8",
    });
    if (packageManager === "npm@12.2.0" || packageManager === "npm@13.0.0") {
      assert.equal(status, 0, stderr);
      assert.equal(
        stdout,
        packageManager === "npm@13.0.0"
          ? "true: exec --yes --package=npm@13.0.0 -- npm install --global --ignore-scripts npm@13.0.0\n"
          : "",
      );
    } else {
      assert.equal(status, 1, JSON.stringify(packageManager));
      assert.match(stderr, /packageManager must be an exact npm version/);
      assert.equal(stdout, "");
    }
  }
});

await test("CI CLI help and invalid commands do not write workflow outputs or a summary", (t) => {
  const f = fixture(t);
  for (const flag of ["-h", "--help"]) {
    const result = f.invoke([flag]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^Usage:/);
    assert.match(result.stdout, /FLEET_REPOSITORY must be set/);
    assert.match(result.stdout, /comma-separated list of fitchmultz\/<repo>/);
    assert.equal(result.stderr, "");
    assert.equal(result.output, "");
    assert.equal(result.summary, "");
  }
  for (const { args, diagnostic } of [
    { args: [], diagnostic: /Choose scope or check/ },
    { args: ["qualify"], diagnostic: /Choose scope or check/ },
    { args: ["check", "--event", "push"], diagnostic: /check takes no options/ },
  ]) {
    const result = f.invoke(args, gate);
    assert.equal(result.status, 1);
    assert.match(result.stderr, diagnostic);
    assert.equal(result.stdout, "");
    assert.equal(result.output, "");
    assert.equal(result.summary, "");
  }
});

await test("non-compatibility changes intentionally skip the fleet through the real CLI", (t) => {
  const f = fixture(t);
  const files = [
    "AGENTS.md",
    "README.md",
    "docs/guide with\nnewline.md",
    ".github/readme/qualification.svg",
    "renovate.json",
    "pi-extensions.json",
    ".fitchhub/standards-record.json",
    ".gitattributes",
    ".ignore",
    ".oxlintrc.json",
    ".github/workflows/baseline.yml",
    "scripts/check-baseline.mjs",
    "scripts/check-quality.mjs",
    "scripts/oxlint-ts-comments.mjs",
    "scripts/quality-compiler-sandbox.mjs",
    "scripts/resolve-node-version.mjs",
    "scripts/workflow-architecture.mjs",
    "scripts/workflow-pins.mjs",
    "scripts/npm-version.mjs",
    "scripts/npm-release.mjs",
    "scripts/npm-registry-visibility.mjs",
    ".github/workflows/npm-release-bump.yml",
    ".github/workflows/npm-release-coverage.yml",
    "scripts/release-coverage.mjs",
    ".github/workflows/npm-release.yml",
    ".github/workflows/pi-canary.yml",
    "tools/check-size.sh",
    "tools/check-waivers.mjs",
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
  planned(f.invoke(["scope", "--event", "workflow_dispatch"]), true, "all", "all");
});

await test("shared and unknown changes run primary macOS lanes unless the paths are Linux-only", async (t) => {
  const linuxPaths = [
    "scripts/apt-install.sh",
    "scripts/apt_wait_locks.py",
    "scripts/setup-linux-dns.sh",
    "scripts/install-baseline-tools.sh",
    ".github/actions/setup-linux-dns/action.yml",
  ];
  const macPaths = [
    "package.json",
    "package-lock.json",
    "scripts/observer/observe.ts",
    "scripts/observer/probe-model.mjs",
    "scripts/official-release.mjs",
    "scripts/future.mjs",
    ".github/workflows/future.yml",
    "future.config",
    "unknown\nREADME.md",
    "scripts/qualify.mjs",
    "scripts/cli-probe.mjs",
    "scripts/npm-package.mjs",
    "scripts/release-fetch.mjs",
    "scripts/hosts.mjs",
    "scripts/official-installer.mjs",
    "scripts/pack-fork.mjs",
    "scripts/resolve-hosts.mjs",
    "scripts/resolve-matrix.mjs",
    "scripts/select-development-host.mjs",
    "scripts/fleet.mjs",
    "scripts/github-actions.mjs",
    "scripts/json-io.mjs",
    "scripts/npm-registry.mjs",
    "scripts/process.mjs",
    "scripts/validation.mjs",
    "scripts/workspace.mjs",
    ".github/workflows/pi-compatibility.yml",
    ".github/workflows/resolve-hosts.yml",
  ];
  for (const path of [...linuxPaths, ...macPaths]) {
    await t.test(path, (subtest) => {
      const f = fixture(subtest);
      f.write("README.md", "docs also changed\n");
      f.write(path, "runtime change\n");
      assert.ok(
        planned(
          f.scope(f.commit()),
          true,
          "all",
          macPaths.includes(path) ? "fleet-pr" : "linux",
        ).reason.includes(JSON.stringify(path)),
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
  const head = missingSmoke.commit();
  const pr = planned(
    missingSmoke.scope(head, "pull_request", baseWithoutSmoke),
    true,
    "all",
    "fleet-pr",
  );
  assert.match(pr.reason, /without a readable pi-fitch-kit smoke entry/);
  planned(missingSmoke.scope(head, "push", baseWithoutSmoke), true, "all", "all");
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
  const withExtra = { ...oneRepo.baseFleet[1], extraPlatforms: ["macos-latest"] };
  oneRepo.write("fleet.json", [oneRepo.baseFleet[0], withExtra]);
  const beforeTimeout = oneRepo.commit();
  planned(oneRepo.scope(beforeTimeout), true, "fitchmultz/pi-zai-mcp", "all");
  oneRepo.write("fleet.json", [
    oneRepo.baseFleet[0],
    { ...withExtra, contractTimeoutMs: { darwin: 1000 } },
  ]);
  planned(
    oneRepo.scope(oneRepo.commit(), "pull_request", beforeTimeout),
    true,
    "fitchmultz/pi-zai-mcp",
    "all",
  );

  const mac = fixture(t);
  const macEntry = { repo: "macuse", kind: "extension", os: "macos-latest" };
  mac.write("fleet.json", [...mac.baseFleet, macEntry]);
  const withMac = mac.commit();
  const darwinScope = { ...macEntry, darwinPaths: ["native/**"] };
  mac.write("fleet.json", [...mac.baseFleet, darwinScope]);
  planned(mac.scope(mac.commit(), "pull_request", withMac), true, "fitchmultz/macuse", "all");
  mac.write("scripts/setup-linux-dns.sh", "linux-only change\n");
  planned(mac.scope(mac.commit(), "pull_request", withMac), true, "all", "all");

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

  const reordered = fixture(t);
  reordered.write(
    "fleet.json",
    reordered.baseFleet
      .map((entry) => Object.fromEntries(Object.entries(entry).reverse()))
      .reverse(),
  );
  planned(reordered.scope(reordered.commit()), false);
});

await test("npm bootstrap and unrecognized fleet fields each require targeted qualification", (t) => {
  for (const change of [{ customFlag: true }, { futureField: { setting: "new" } }]) {
    const f = fixture(t);
    f.write("fleet.json", [f.baseFleet[0], { ...f.baseFleet[1], ...change }]);
    planned(f.scope(f.commit()), true, "fitchmultz/pi-zai-mcp");
  }
});

await test("a fleet entry edit and CI wiring edit together qualify the changed entry", (t) => {
  const f = fixture(t);
  f.write("fleet.json", [f.baseFleet[0], { ...f.baseFleet[1], nodes: ["24", "26"] }]);
  f.write(".github/workflows/ci.yml", "ci wiring change\n");
  const plan = planned(f.scope(f.commit()), true, "fitchmultz/pi-zai-mcp");
  assert.deepEqual(plan.files.sort(), [".github/workflows/ci.yml", "fleet.json"]);
  assert.match(plan.reason, /fleet\.json compatibility entries changed/);
});

await test("invalid fleet inventories on either side fail closed to the full fleet", async (t) => {
  for (const [name, inventory] of Object.entries({
    "missing file": undefined,
    "malformed JSON": "{not-json\n",
    "non-array": { repo: "pi-fitch-kit" },
    "empty array": [],
    "non-object entry": [null],
    "non-string repository": [{ repo: 42 }],
    "invalid repository slug": [{ repo: "fitchmultz/pi-fitch-kit" }],
    "dot repository slug": [{ repo: ".." }],
    "duplicate repository": [{ repo: "pi-fitch-kit" }, { repo: "pi-fitch-kit" }],
  })) {
    await t.test(name, (subtest) => {
      const f = fixture(subtest);
      if (inventory === undefined) {
        rmSync(join(f.root, "fleet.json"));
      } else {
        f.write("fleet.json", inventory);
      }
      const malformed = f.commit();
      const pr = planned(f.scope(malformed), true, "all", "fleet-pr");
      assert.match(pr.reason, /fleet\.json could not be compared/);
      planned(f.scope(malformed, "push"), true, "all", "all");
      f.write("fleet.json", f.baseFleet);
      planned(f.scope(f.commit(), "pull_request", malformed), true, "all", "fleet-pr");
    });
  }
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
      const plan = planned(f.scope(f.commit()), true, "all", "fleet-pr");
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
  planned(f.scope(f.commit(), "push"), true, "all", "all");
});

await test("invalid events and unavailable or noncommit refs never emit a fast-path decision", (t) => {
  const f = fixture(t);
  planned(f.scope(f.base), true, "all", "fleet-pr");
  planned(f.scope(f.base, "push"), true, "all", "all");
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

await test("a PR with no merge base fails without reporting a scope decision", (t) => {
  const f = fixture(t);
  const unrelated = f.git("commit-tree", `${f.base}^{tree}`, "-m", "unrelated root");
  const result = f.scope(unrelated);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /git merge-base/);
  assert.equal(result.stdout, "");
  assert.equal(result.output, "");
  assert.equal(result.summary, "");
});

await test("automation requires every cheap check and only permits an explicit intentional fleet skip", (t) => {
  const f = fixture(t);
  for (const environment of [
    gate,
    { ...gate, FLEET_REPOSITORY: "fitchmultz/pi-fitch-kit" },
    { ...gate, FLEET_REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/Pi_Zai.mcp" },
    { ...gate, FLEET_REQUIRED: "false", FLEET_REPOSITORY: "", FLEET: "skipped" },
  ]) {
    const result = f.invoke(["check"], environment);
    assert.equal(result.status, 0, result.stderr);
    const repository = environment.FLEET_REPOSITORY;
    const qualification = repository.startsWith("fitchmultz/")
      ? `targeted fleet qualification (${repository})`
      : "full fleet qualification";
    assert.ok(
      result.summary.includes(
        environment.FLEET === "skipped" ? "not fleet qualification" : qualification,
      ),
      result.summary,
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
      assert.match(result.stderr, new RegExp(`^${name} must succeed`));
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
      assert.match(result.stderr, /^Fleet must succeed/);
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

await test("the automation gate requires an explicit and valid fleet repository selection", (t) => {
  const malformed = [
    "",
    " ",
    "pi-fitch-kit",
    "other/pi-fitch-kit",
    "fitchmultz/",
    "fitchmultz/.",
    "fitchmultz/..",
    "fitchmultz/pi/fitch-kit",
    "fitchmultz/pi fitch kit",
    "fitchmultz/pi-fitch-kit\n",
    "fitchmultz/pi-fitch-kit,",
    "fitchmultz/pi-fitch-kit, fitchmultz/pi-zai-mcp",
    "fitchmultz/pi-fitch-kit,pi-zai-mcp",
    "all,fitchmultz/pi-fitch-kit",
  ];
  const cases = [
    { required: "true", repository: undefined, error: /FLEET_REPOSITORY must be set/ },
    { required: "false", repository: undefined, error: /FLEET_REPOSITORY must be set/ },
    { required: "false", repository: " ", error: /must be empty when FLEET_REQUIRED=false/ },
    ...malformed.map((repository) => ({
      required: "true",
      repository,
      error: /must be all or a comma-separated list/,
    })),
  ];
  const f = fixture(t);
  for (const { required, repository, error } of cases) {
    const result = f.invoke(["check"], {
      ...gate,
      FLEET_REQUIRED: required,
      FLEET_REPOSITORY: repository,
    });
    assert.equal(result.status, 1, JSON.stringify({ required, repository }));
    assert.match(result.stderr, error);
    assert.equal(result.output, "");
    assert.equal(result.summary, "");
  }
});

await test("a main push intentionally skips the fleet its pull request already qualified", (t) => {
  const f = fixture(t);
  f.write("scripts/setup-linux-dns.sh", "runtime change\n");
  planned(f.scope(f.commit(), "push"), true, "all", "linux");
  const result = f.invoke(["check"], { ...gate, FLEET: "skipped", EVENT: "push" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.summary, /main push/);
  assert.match(result.summary, /daily canary/);
  const failure = f.invoke(["check"], { ...gate, FLEET: "failure", EVENT: "push" });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /Fleet must succeed or be intentionally skipped/);
  for (const event of ["pull_request", "workflow_dispatch", "schedule", ""]) {
    assert.equal(
      f.invoke(["check"], { ...gate, FLEET: "skipped", EVENT: event }).status,
      1,
      `event=${event === "" ? "(none)" : event}`,
    );
  }
});

await test("a successful unrequired fleet job does not claim full qualification", (t) => {
  const f = fixture(t);
  const result = f.invoke(["check"], { ...gate, FLEET_REQUIRED: "false", FLEET_REPOSITORY: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.summary, "Automation passed. No fleet qualification was required.\n");
});
