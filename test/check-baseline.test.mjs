import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { spawnCapture } from "../scripts/process.mjs";
import { readRecord, records, string } from "../scripts/validation.mjs";

const script = fileURLToPath(new URL("../scripts/check-baseline.mjs", import.meta.url));
const baselineWorkflowPath = new URL("../.github/workflows/baseline.yml", import.meta.url);
const installed = existsSync(new URL("../node_modules/yaml", import.meta.url));
const options = { skip: !installed && "Runs in configuration after npm ci" };

await test(
  "baseline subprocess timeouts fit within the workflow job timeout",
  options,
  async () => {
    const { parse } = await import("yaml");
    const { DEFAULT_COMMAND_TIMEOUT_MS, RUST_CLIPPY_TIMEOUT_MS } =
      await import("../scripts/check-baseline.mjs");
    const { defaultCheckTimeoutMs } = await import("../scripts/check-quality.mjs");
    const { jobs } = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
    const minutes = readRecord(readRecord(jobs)["baseline"])["timeout-minutes"];
    assert.ok(typeof minutes === "number");
    assert.equal(DEFAULT_COMMAND_TIMEOUT_MS, 300_000);
    assert.equal(defaultCheckTimeoutMs, DEFAULT_COMMAND_TIMEOUT_MS);
    assert.equal(RUST_CLIPPY_TIMEOUT_MS, 1_200_000);
    for (const [name, timeout] of Object.entries({
      DEFAULT_COMMAND_TIMEOUT_MS,
      RUST_CLIPPY_TIMEOUT_MS,
      defaultCheckTimeoutMs,
    })) {
      assert.ok(
        timeout < minutes * 60_000,
        `${name} must be shorter than the baseline job timeout`,
      );
    }
  },
);
const link = "https://fitchhub.com/standards/agent-baseline.md";
const recordFile = ".fitchhub/standards-record.json";
const baselineStandard = {
  slug: "agent-baseline",
  version: "v1.8",
  url: "https://fitchhub.com/standards/agent-baseline/v1.8.md",
};
const waiver = {
  id: "test-waiver",
  rule: "agent-baseline/workflow-pin",
  scope: "AGENTS.md",
  reason: "Exercise the baseline waiver gate.",
  compensatingCheck: "Run the fixture checks.",
  approvedBy: "fixture",
  approvedAt: "2026-12-30",
  expiresOn: "9999-12-31",
  removalCommand: "exit 1",
};

/** @param {Record<string, unknown>[]} waivers */
const standardsRecord = (waivers) =>
  JSON.stringify({ standards: [baselineStandard], waivers, sizeOverrides: [] });

const compilerOptions = {
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noPropertyAccessFromIndexSignature: true,
  allowUnusedLabels: false,
  allowUnreachableCode: false,
  noUncheckedSideEffectImports: true,
  forceConsistentCasingInFileNames: true,
  erasableSyntaxOnly: true,
  verbatimModuleSyntax: true,
  lib: ["es2025", "ESNext.Disposable"],
};

const scrubbedEnvKeys = [
  "SHELLCHECK",
  "SHELLCHECK_OPTS",
  "ACTIONLINT",
  "RUFF",
  "NODE_OPTIONS",
  "CARGO_BUILD_WARNINGS",
  "FORCE_COLOR",
  "NO_COLOR",
];

/** @param {NodeJS.ProcessEnv} [overrides] @returns {NodeJS.ProcessEnv} */
function hermeticEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of scrubbedEnvKeys) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

/** @param {import('node:test').TestContext} t */
function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "baseline-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  /** @type {Set<string>} */
  const pending = new Set();
  /** @param {string} path @param {string} content */
  function track(path, content) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
    pending.add(path);
  }
  track(recordFile, standardsRecord([]));
  function stage() {
    if (pending.size > 0) {
      execFileSync("git", ["add", "--force", "--", ...pending], { cwd });
      pending.clear();
    }
  }
  /** @param {number} expected @param {NodeJS.ProcessEnv} [env] @param {readonly string[]} [args] */
  function run(expected, env = {}, args = []) {
    stage();
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd,
      env: hermeticEnv(env),
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, expected, log);
    return log;
  }
  return { cwd, track, stage, run };
}

/** @param {ReturnType<typeof checkout>} fixture @param {readonly {file: string, step: string}[]} rejected */
function assertArchitectureRejections({ cwd, run }, rejected) {
  const log = run(1);
  for (const { file, step } of rejected) {
    const expected = `${file}: ${step}: home-linux-isolated`;
    assert.ok(log.includes(expected), `Missing ${expected}\n${log}`);
    rmSync(join(cwd, file));
  }
}

await test(
  "baseline CLI supports --help/-h and rejects unknown flags or extra args",
  options,
  (t) => {
    const dir = mkdtempSync(join(tmpdir(), "baseline-cli-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    for (const flag of ["--help", "-h"]) {
      const help = spawnSync(process.execPath, [script, flag], {
        cwd: dir,
        env: hermeticEnv(),
        encoding: "utf8",
      });
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /^Usage: node scripts\/check-baseline\.mjs/);
    }
    const unknown = spawnSync(process.execPath, [script, "--bogus"], {
      cwd: dir,
      env: hermeticEnv(),
      encoding: "utf8",
    });
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown option: --bogus/);

    const extra = spawnSync(process.execPath, [script, "extra"], {
      cwd: dir,
      env: hermeticEnv(),
      encoding: "utf8",
    });
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /Unexpected arguments: extra/);
    const helpExtra = spawnSync(process.execPath, [script, "--help", "extra"], {
      cwd: dir,
      env: hermeticEnv(),
      encoding: "utf8",
    });
    assert.equal(helpExtra.status, 1);
    assert.match(helpExtra.stderr, /Unexpected arguments: --help extra/);
  },
);

await test(
  "baseline requires the canonical link in a tracked root instruction file",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    writeFileSync(join(cwd, "AGENTS.md"), link);
    track("nested/AGENTS.md", link);
    track("AGENTS.override.md", `${link}.old`);
    assert.match(
      run(1),
      /Link https:\/\/fitchhub\.com\/standards\/agent-baseline\.md in AGENTS\.md or AGENTS\.override\.md/,
    );
    track("AGENTS.override.md", `[Baseline](${link})`);
    writeFileSync(join(cwd, "scratch.ts"), "not checked");
    run(0);
  },
);

await test(
  "baseline checks actual nested TS project roots, effective options, lint and format",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
    track("pkg/.oxlintrc.json", '{"rules":{"no-debugger":"off"}}');
    track("pkg/index.ts", "export const value = 1;\n");
    assert.match(run(1), /tsconfig: missing project roots: pkg\/index\.ts/);
    track("pkg/tsconfig.json", '{"extends":"../base.json","files":["index.ts"]}');
    track("base.json", JSON.stringify({ compilerOptions: { ...compilerOptions, strict: false } }));
    assert.match(run(1), /must enable strict/);
    track("base.json", JSON.stringify({ compilerOptions }));
    run(0);
    track("tsconfig.json", '{"files":[],"references":[{"path":"./pkg"},{"path":"./extra.json"}]}');
    assert.match(run(1), /extra\.json/);
    track(
      "extra.json",
      '{"extends":"./base.json","files":["pkg/index.ts"],"compilerOptions":{"strict":false}}',
    );
    assert.match(run(1), /extra\.json: must enable strict/);
    track("extra.json", '{"extends":"./base.json","files":["pkg/index.ts"]}');
    run(0);
    track("pkg/index.ts", "debugger;\n");
    run(0);
    track("pkg/.oxlintrc.json", '{"extends":["../.oxlintrc.json"]}');
    assert.match(run(1), /no-debugger/);
    track("pkg/index.ts", "export const value=1\n");
    assert.match(run(1), /format: exit 1/);
    track("pkg/omitted.ts", "export const value = 2;\n");
    assert.match(run(1), /missing project roots: pkg\/omitted.ts/);
  },
);

await test(
  "baseline enforces the repository ban-ts-comment policy for external callers",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".oxlintrc.json", '{"rules":{"no-debugger":"error"}}');
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...compilerOptions, allowJs: true, checkJs: true, noEmit: true },
        files: ["index.ts", "module.mjs", "index.test-d.ts"],
      }),
    );
    track("index.ts", "export const value: number = 1;\n");
    track("module.mjs", 'export const example = "// @ts-nocheck";\n');
    track("index.test-d.ts", '// @ts-expect-error Requires a number\nMath.abs("bad");\n');
    run(0);
    track("module.mjs", "// @ts-nocheck\nexport const value = 1;\n");
    assert.match(run(1), /module\.mjs:1: repo-policy\/ban-ts-comment:/);
    track("module.mjs", "export const value = 1;\n");
    track(
      "index.ts",
      '// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\nexport const value: number = "bad";\n',
    );
    assert.match(run(1), /index\.ts:2: repo-policy\/ban-ts-comment:/);
    track("index.ts", "// @TS-IGNORE\nexport const value: number = 1;\n");
    assert.match(run(1), /index\.ts:1: repo-policy\/ban-ts-comment:/);
  },
);

await test(
  "external callers can document a local lint exception without relaxing the baseline TS policy",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".oxlintrc.json", '{"rules":{"no-control-regex":"error"}}');
    track("tsconfig.json", JSON.stringify({ compilerOptions }));
    const source = "export const control = /[\\x00-\\x1f]/;\n";
    track("index.ts", source);
    assert.match(run(1), /no-control-regex/);
    const exception =
      "// oxlint-disable-next-line no-control-regex -- QX-001: Reject ASCII control characters.\n";
    track("index.ts", exception + source);
    run(0);
    track("index.ts", `// @ts-nocheck\n${exception}${source}`);
    assert.match(run(1), /index\.ts:1: repo-policy\/ban-ts-comment:/);
  },
);

await test(
  "baseline policy preserves caller-disabled lint rules while banning ts comments",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".oxlintrc.json", '{"rules":{"no-control-regex":"off"}}');
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...compilerOptions, noEmit: true },
        files: ["index.ts"],
      }),
    );
    const source =
      "const pattern = /[\\x00-\\x1f]/;\n" +
      'export const value: number = pattern.test("a") ? 1 : 2;\n';
    track("index.ts", source);
    run(0);
    track("index.ts", `// @ts-nocheck\n${source}`);
    assert.match(run(1), /index\.ts:1: repo-policy\/ban-ts-comment:/);
  },
);

await test(
  "standalone nested projects find only their own installed ambient types",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    track(
      "pkg/tsconfig.json",
      JSON.stringify({ compilerOptions: { ...compilerOptions, types: ["local"] } }),
    );
    track("pkg/index.ts", "export const value: number = ambient;\n");
    const types = join(cwd, "pkg/node_modules/@types/local");
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, "index.d.ts"), "declare const ambient: number;\n");
    run(0);
    writeFileSync(join(types, "index.d.ts"), "declare const ambient: string;\n");
    assert.match(run(1), /TS2322/);
    assert.deepEqual(readdirSync(join(cwd, "pkg")).sort(), [
      "index.ts",
      "node_modules",
      "tsconfig.json",
    ]);
  },
);

await test(
  "solution builds resolve workspace packages and nested types without leaving outputs",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    track("tsconfig.json", '{"files":[],"references":[{"path":"./app"}]}');
    const project = {
      compilerOptions: {
        ...compilerOptions,
        composite: true,
        rootDir: ".",
        outDir: "build",
        listEmittedFiles: true,
        diagnostics: true,
      },
      files: ["index.ts"],
    };
    track("lib/tsconfig.json", JSON.stringify(project));
    track("lib/package.json", '{"name":"workspace-lib","types":"build/index.d.ts"}');
    track("lib/index.ts", "export const value = 1;\n");
    mkdirSync(join(cwd, "node_modules/@scope"), { recursive: true });
    symlinkSync("../lib", join(cwd, "node_modules/workspace-lib"), "dir");
    symlinkSync(join(cwd, "lib"), join(cwd, "node_modules/@scope/pkg"), "dir");
    const consumer = join(cwd, "node_modules/consumer");
    mkdirSync(consumer);
    writeFileSync(join(consumer, "index.d.ts"), 'export { value } from "workspace-lib";\n');
    const types = join(cwd, "app/node_modules/@types/local");
    mkdirSync(types, { recursive: true });
    writeFileSync(join(types, "index.d.ts"), "type Local = number;\n");
    const cache = join(cwd, "app/node_modules/.cache");
    mkdirSync(cache);
    writeFileSync(join(cache, "app.tsbuildinfo"), "original");
    track(
      "app/tsconfig.json",
      JSON.stringify({
        ...project,
        compilerOptions: {
          ...project.compilerOptions,
          types: ["local"],
          tsBuildInfoFile: "node_modules/.cache/app.tsbuildinfo",
        },
        references: [{ path: "../lib" }],
      }),
    );
    track(
      "app/index.ts",
      'import { value } from "consumer";\nimport { value as scoped } from "@scope/pkg";\nexport const result: Local[] = [value, scoped];\n',
    );
    run(0);
    // An installed declaration must not resolve its peer's stale checkout output.
    mkdirSync(join(cwd, "lib/build"));
    const stale = join(cwd, "lib/build/index.d.ts");
    writeFileSync(stale, "export declare const value: string;\n");
    run(0);
    assert.equal(readFileSync(stale, "utf8"), "export declare const value: string;\n");
    rmSync(join(cwd, "lib/build"), { recursive: true });
    track("lib/index.ts", 'export const value = "wrong";\n');
    assert.match(run(1), /TS2322/);
    track("lib/index.ts", "export const value = 1;\n");
    track("lib/tsconfig.json", JSON.stringify({ ...project, references: [{ path: "../app" }] }));
    assert.match(run(1), /TS6202/);
    assert.equal(readFileSync(join(cache, "app.tsbuildinfo"), "utf8"), "original");
    assert.deepEqual(readdirSync(join(cwd, "app")).sort(), [
      "index.ts",
      "node_modules",
      "tsconfig.json",
    ]);
    assert.deepEqual(readdirSync(join(cwd, "lib")).sort(), [
      "index.ts",
      "package.json",
      "tsconfig.json",
    ]);
  },
);

await test(
  "baseline installs root and nested npm and pnpm locks with --ignore-scripts, --frozen-lockfile, and </dev/null",
  options,
  async (t) => {
    const { cwd, stage, track } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
    const steps = records(readRecord(readRecord(workflow["jobs"])["baseline"])["steps"]);
    const command = string(
      steps.find((step) => step["name"] === "Install caller dependencies for type checking")?.[
        "run"
      ],
    );
    assert.match(command, /npm ci --prefix "\$project" --ignore-scripts/);
    assert.match(command, /pnpm install --frozen-lockfile --ignore-scripts/);
    assert.match(command, /<\/dev\/null/);

    const sentinel = join(cwd, "postinstall-sentinel");
    track(
      "dep/package.json",
      JSON.stringify({
        name: "dep",
        version: "1.0.0",
        scripts: {
          postinstall: `node -e 'require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "ran")'`,
        },
      }),
    );
    for (const directory of [".", "nested project"]) {
      const dependency = directory === "." ? "./dep" : "../dep";
      track(
        join(directory, "package.json"),
        JSON.stringify({
          name: "fixture",
          version: "1.0.0",
          dependencies: { dep: `file:${dependency}` },
        }),
      );
      const project = join(cwd, directory);
      execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--package-lock-only"], {
        cwd: project,
        env: hermeticEnv(),
      });
      execFileSync("git", ["add", "package-lock.json"], { cwd: project });
    }
    const pnpm = "pnpm project";
    track(
      `${pnpm}/package.json`,
      JSON.stringify({ name: "fixture", dependencies: { dep: "link:../dep" } }),
    );
    execFileSync("pnpm", ["install", "--offline", "--ignore-scripts", "--lockfile-only"], {
      cwd: join(cwd, pnpm),
      env: hermeticEnv(),
    });
    execFileSync("git", ["add", `${pnpm}/pnpm-lock.yaml`], { cwd });
    track("vendor/node_modules/example/package-lock.json", "not a project");
    track("vendor/node_modules/example/pnpm-lock.yaml", "not a project");
    stage();
    execFileSync("bash", ["-eo", "pipefail", "-c", command], {
      cwd,
      env: hermeticEnv({ npm_config_offline: "true" }),
    });
    for (const directory of [".", "nested project", pnpm]) {
      assert.ok(existsSync(join(cwd, directory, "node_modules/dep/package.json")), directory);
    }
    assert.equal(
      existsSync(sentinel),
      false,
      "postinstall script must not run under --ignore-scripts",
    );
  },
);

await test(
  "baseline workflow enforces permissions, action SHA pins, timeout, Cargo hashFiles exclusion, description, and runner admission",
  options,
  async () => {
    const { parse } = await import("yaml");
    /** @param {string} name */
    function readWorkflow(name) {
      const file = new URL(`../.github/workflows/${name}.yml`, import.meta.url);
      return readRecord(parse(readFileSync(file, "utf8")));
    }
    const baselineWf = readWorkflow("baseline");
    assert.deepEqual(baselineWf["permissions"], { contents: "read" });
    const inputs = readRecord(readRecord(readRecord(baselineWf["on"])["workflow_call"])["inputs"]);
    const nodeDesc = string(readRecord(inputs["node-version"])["description"]);
    assert.match(nodeDesc, /volta\.node\s*->\s*devEngines\.runtime\s+node\s*->\s*engines\.node/);

    const baseline = readRecord(readRecord(baselineWf["jobs"])["baseline"]);
    assert.equal(baseline["timeout-minutes"], 25);
    const steps = records(baseline["steps"]);
    const rustStep = steps.find(
      (step) => step["name"] === "Add Rust checks to the selected toolchain",
    );
    assert.equal(
      string(rustStep?.["if"]),
      "hashFiles('source/**/Cargo.toml', '!source/**/node_modules/**') != ''",
    );

    /** @param {unknown} expression */
    const normalize = (expression) => string(expression).replaceAll(/\s+/g, " ");
    const admission = normalize(baseline["if"]).slice(3, -2).trim();
    assert.equal(
      admission,
      [
        "toJSON(github.event.repository.private) == 'false' || (",
        "github.event.repository.private == true &&",
        "vars.SELF_HOSTED_RUNNERS == 'true' &&",
        `contains(fromJSON('["57411549","337509799"]'), github.actor_id) &&`,
        `contains(fromJSON('["fitchmultz","pi-durable[bot]"]'), github.triggering_actor) &&`,
        "( (github.event_name == 'push' && github.ref == 'refs/heads/main') ||",
        "github.event_name == 'workflow_dispatch' ||",
        "(github.event_name == 'pull_request' &&",
        "github.event.pull_request.head.repo.full_name != '' &&",
        "github.event.pull_request.head.repo.full_name == github.repository &&",
        "contains(fromJSON('[57411549,337509799]'), github.event.pull_request.user.id)) ) )",
      ].join(" "),
    );
    assert.deepEqual(readWorkflow("pi-canary")["concurrency"], {
      group: "pi-release-canary",
      "cancel-in-progress": false,
      queue: "max",
    });
    const compatibility = readRecord(readWorkflow("pi-compatibility")["jobs"]);
    for (const [id, value] of Object.entries(compatibility)) {
      const job = readRecord(value);
      const condition = normalize(job["if"]);
      if (job["runs-on"] === "ubuntu-latest") {
        assert.match(
          condition,
          /&& toJSON\(github\.event\.repository\.private\) == 'false' \}\}$/,
          id,
        );
      } else {
        assert.ok(condition.includes(admission), id);
      }
    }
    for (const [name, job] of Object.entries({
      baseline,
      compatibility: readRecord(compatibility["compatibility"]),
    })) {
      assert.equal(
        normalize(job["name"]),
        `\${{ (${admission}) && '${name}' || '${name} - CI not run (no admitted free runner)' }}`,
      );
    }
  },
);

await test("automation pins its own workflow and action dependencies", options, async () => {
  const { parse } = await import("yaml");
  const {
    actionFilePattern,
    checkActionPins,
    checkWorkflowPins,
    workflowFilePattern,
    workflowPinWaiverScopes,
  } = await import("../scripts/workflow-pins.mjs");
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const scopes = workflowPinWaiverScopes(cwd);
  const files = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).split("\0");
  for (const file of files) {
    if (workflowFilePattern.test(file)) {
      checkWorkflowPins(file, readRecord(parse(readFileSync(join(cwd, file), "utf8"))), scopes);
    }
    if (actionFilePattern.test(file)) {
      checkActionPins(file, readRecord(parse(readFileSync(join(cwd, file), "utf8"))));
    }
  }
});

await test(
  "baseline rejects missing, expired, and stale waiver records and oversized worktree files",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    run(0);
    rmSync(join(cwd, recordFile));
    assert.match(run(1), /Failed to read standards record/);

    track(recordFile, standardsRecord([{ ...waiver, expiresOn: "2000-01-01" }]));
    assert.match(run(1), /Waiver test-waiver expired on 2000-01-01/);
    track(recordFile, standardsRecord([{ ...waiver, scope: "missing/file.yml" }]));
    assert.match(run(1), /Waiver test-waiver is stale\/orphaned/);
    track(recordFile, standardsRecord([{ ...waiver, removalCommand: "exit 0" }]));
    assert.match(run(1), /Waiver test-waiver is stale: removalCommand exited 0/);

    track(recordFile, standardsRecord([waiver]));
    run(0);
    writeFileSync(join(cwd, "oversized.sh"), `#!/bin/sh\n${"# padding\n".repeat(600)}`);
    assert.match(run(1), /oversized\.sh: .*601 lines \(limit 600\)/);
  },
);

await test("baseline enforces workflow and action commit and container pins", options, (t) => {
  const { track, run } = checkout(t);
  track("AGENTS.md", link);
  const sha = "a".repeat(40);
  const digest = "b".repeat(64);
  const action = "custom/composite/action.yaml";
  const workflow = ".github/workflows/pins.yaml";

  /** @param {string} uses */
  const composite = (uses) =>
    track(
      action,
      JSON.stringify({
        name: "Pinned action",
        description: "Pin fixture",
        runs: {
          using: "composite",
          steps: [{ uses }],
        },
      }),
    );

  /** @param {Record<string, unknown>} [overrides] @param {string} [uses] */
  function writeWorkflow(overrides = {}, uses = `owner/repo/.github/workflows/build.yml@${sha}`) {
    track(
      workflow,
      JSON.stringify({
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
      }),
    );
  }

  composite(`docker://alpine@sha256:${digest}`);
  writeWorkflow();
  run(0);

  for (const ref of ["v4", "a".repeat(39), "A".repeat(40)]) {
    composite(`actions/checkout@${ref}`);
    assert.match(run(1), /composite\/action\.yaml step 1 uses: .*full 40-character commit SHA/);
  }
  composite("docker://alpine:latest");
  assert.match(run(1), /composite\/action\.yaml step 1 uses: .*full @sha256 digest/);
  composite(`actions/checkout@${sha}`);

  writeWorkflow({}, "someone/.github/.github/workflows/build.yml@main");
  assert.match(run(1), /pins\.yaml: reusable uses: .*full 40-character commit SHA/);
  writeWorkflow({ steps: [{ uses: "docker://alpine:latest" }] });
  assert.match(run(1), /pins\.yaml: build step 1 uses: .*full @sha256 digest/);
  writeWorkflow({ container: { image: "node:26" } });
  assert.match(run(1), /pins\.yaml: build container: .*full @sha256 digest/);
  writeWorkflow({ services: { redis: { image: `redis@sha256:${digest.toUpperCase()}` } } });
  assert.match(run(1), /pins\.yaml: build service redis: .*full @sha256 digest/);
  writeWorkflow({ container: { image: `node:26@sha256:${digest}` } });
  run(0);
});

await test("baseline checks docker image pins in root action metadata", options, (t) => {
  const { track, run } = checkout(t);
  track("AGENTS.md", link);
  track("action.yml", "runs:\n  using: docker\n  image: docker://alpine:latest\n");
  assert.match(run(1), /action\.yml: runs\.image: .*full @sha256 digest/);
});

await test(
  "privileged first-party @main calls require an active workflow pin waiver covering the caller",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    const file = ".github/workflows/caller.yml";
    const uses = "fitchmultz/.github/.github/workflows/baseline.yml@main";

    /** @param {Record<string, unknown>} [job] @param {Record<string, unknown>} [workflow] */
    const caller = (job = {}, workflow = {}) =>
      track(file, JSON.stringify({ on: "push", jobs: { caller: { uses, ...job } }, ...workflow }));

    caller();
    run(0);
    for (const job of [
      { secrets: "inherit" },
      { secrets: { token: "${{ secrets.TOKEN }}" } },
      { permissions: { "id-token": "write" } },
      { permissions: "write-all" },
    ]) {
      caller(job);
      assert.match(run(1), /caller\.yml: caller uses: .*agent-baseline\/workflow-pin waiver/);
    }
    caller({}, { permissions: "write-all" });
    assert.match(run(1), /caller\.yml: caller uses: .*agent-baseline\/workflow-pin waiver/);
    for (const permissions of [{ contents: "read" }, {}]) {
      caller({ permissions }, { permissions: { "id-token": "write" } });
      run(0);
    }
    caller({}, { permissions: { "id-token": "write" } });
    for (const unrelatedRule of [
      "oxlint-oxfmt/skip-lib-check",
      "agent-baseline/workflow-runner-architecture",
    ]) {
      track(recordFile, standardsRecord([{ ...waiver, scope: ".", rule: unrelatedRule }]));
      assert.match(run(1), /caller\.yml: caller uses: .*agent-baseline\/workflow-pin waiver/);
    }
    track(recordFile, standardsRecord([waiver]));
    assert.match(run(1), /caller\.yml: caller uses: .*agent-baseline\/workflow-pin waiver/);

    caller({ secrets: "inherit" }, { permissions: { "id-token": "write" } });
    for (const [scope, rule] of [
      [file, "agent-baseline/workflow-pin"],
      [".github/workflows", "agent-baseline/github-actions-sha-pin"],
      [".", "agent-baseline/workflow-pin"],
    ]) {
      track(recordFile, standardsRecord([{ ...waiver, scope, rule }]));
      run(0);
    }
    track(recordFile, standardsRecord([{ ...waiver, scope: file, expiresOn: "2000-01-01" }]));
    assert.match(run(1), /Waiver test-waiver expired/);
    track(recordFile, standardsRecord([{ ...waiver, scope: file, removalCommand: "exit 0" }]));
    assert.match(run(1), /Waiver test-waiver is stale: removalCommand exited 0/);
  },
);

await test(
  "baseline Node resolver handles BOM/CRLF/comments, precedence, AUTOMATION_NODE env, and rejects multiline/CR",
  options,
  async (t) => {
    const { cwd } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
    const steps = records(readRecord(readRecord(workflow["jobs"])["baseline"])["steps"]);
    const resolveIndex = steps.findIndex((step) => step["name"] === "Resolve Node.js version");
    const command = string(steps[resolveIndex]?.["run"]);
    const automationSetupIndex = steps.findIndex(
      (step) => step["name"] === "Use Node.js 26 for the baseline automation",
    );
    const automationInstallIndex = steps.findIndex(
      (step) => step["name"] === "Install the pinned quality tools",
    );
    assert.ok(automationSetupIndex >= 0 && automationSetupIndex < resolveIndex);
    assert.ok(automationInstallIndex >= 0 && automationInstallIndex < resolveIndex);
    assert.match(
      string(steps.find((step) => step["id"] === "automation_node")?.["run"]),
      /AUTOMATION_NODE="\$\(command -v node\)"/,
    );
    const checkStep = steps.find((step) => step["name"] === "Check tracked sources");
    assert.equal(
      readRecord(checkStep?.["env"])["AUTOMATION_NODE"],
      "${{ steps.automation_node.outputs.node }}",
    );
    assert.equal(
      string(checkStep?.["run"]).trim(),
      'command -v shellcheck >/dev/null\n"$AUTOMATION_NODE" ../automation/scripts/check-baseline.mjs',
    );
    assert.match(
      command,
      /"\$AUTOMATION_NODE" \.\.\/automation\/scripts\/resolve-node-version\.mjs/,
    );
    assert.doesNotMatch(command, /\b(?:python3|jq)\b/);

    const automation = join(cwd, "automation");
    const automationScripts = join(automation, "scripts");
    mkdirSync(automationScripts, { recursive: true });
    copyFileSync(
      new URL("../scripts/resolve-node-version.mjs", import.meta.url),
      join(automationScripts, "resolve-node-version.mjs"),
    );
    /** @param {string} name @returns {string} */
    const directory = (name) => {
      const parent = join(cwd, name);
      const path = join(parent, "source");
      mkdirSync(path, { recursive: true });
      symlinkSync(automation, join(parent, "automation"), "dir");
      return path;
    };
    /** @param {string} path @param {string} [requested] @param {NodeJS.ProcessEnv} [env] */
    const execute = (path, requested = "", env = {}) => {
      const output = join(path, "github-output");
      writeFileSync(output, "");
      return spawnSync("bash", ["-eo", "pipefail", "-c", command], {
        cwd: path,
        env: hermeticEnv({
          AUTOMATION_NODE: process.execPath,
          GITHUB_OUTPUT: output,
          REQUESTED_NODE_VERSION: requested,
          ...env,
        }),
        encoding: "utf8",
      });
    };
    /** @param {string} path @param {string} [requested] */
    const resolveVersion = (path, requested = "") => {
      const result = execute(path, requested);
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(join(path, "github-output"), "utf8");
    };

    const nvmrc = directory("nvmrc");
    writeFileSync(join(nvmrc, ".nvmrc"), "lts/*\n# alias\n");
    assert.equal(resolveVersion(nvmrc), "version=lts/*\n");

    const commented = directory("commented");
    writeFileSync(join(commented, ".nvmrc"), "24 # LTS\n");
    assert.equal(resolveVersion(commented), "version=24\n");

    const bomCrlf = directory("bom-crlf");
    writeFileSync(join(bomCrlf, ".nvmrc"), "\uFEFF# header comment\r\n\r\n  24.24.0 # pinned \r\n");
    assert.equal(resolveVersion(bomCrlf), "version=24.24.0\n");

    const nodeVersion = directory("node-version");
    writeFileSync(join(nodeVersion, ".node-version"), "\uFEFFnode\r\n");
    assert.equal(resolveVersion(nodeVersion), "version=node\n");

    const bomPkg = directory("bom");
    writeFileSync(
      join(bomPkg, "package.json"),
      `\uFEFF${JSON.stringify({ engines: { node: "22" } })}`,
    );
    assert.equal(resolveVersion(bomPkg), "version=22\n");

    const precedence = directory("precedence");
    writeFileSync(
      join(precedence, "package.json"),
      JSON.stringify({
        volta: { node: "24.1.0" },
        devEngines: { runtime: [{ name: "node", version: "22.0.0" }] },
        engines: { node: "20.0.0" },
      }),
    );
    assert.equal(resolveVersion(precedence), "version=24.1.0\n");

    const whitespace = directory("whitespace");
    writeFileSync(
      join(whitespace, "package.json"),
      JSON.stringify({ volta: { node: "   " }, engines: { node: "20" } }),
    );
    assert.equal(resolveVersion(whitespace), "version=20\n");

    const runtimeWhitespace = directory("runtime-whitespace");
    writeFileSync(
      join(runtimeWhitespace, "package.json"),
      JSON.stringify({
        devEngines: { runtime: [{ name: "node", version: "   " }] },
        engines: { node: "24" },
      }),
    );
    assert.equal(resolveVersion(runtimeWhitespace), "version=24\n");

    const runtimeObject = directory("runtime-object");
    writeFileSync(
      join(runtimeObject, "package.json"),
      JSON.stringify({
        devEngines: { runtime: { name: "node", version: " 22 " } },
        engines: { node: "24" },
      }),
    );
    assert.equal(resolveVersion(runtimeObject), "version=22\n");

    const runtimeObjectWhitespace = directory("runtime-object-whitespace");
    writeFileSync(
      join(runtimeObjectWhitespace, "package.json"),
      JSON.stringify({
        devEngines: { runtime: { name: "node", version: "   " } },
        engines: { node: "20" },
      }),
    );
    assert.equal(resolveVersion(runtimeObjectWhitespace), "version=20\n");

    const declaredAbsent = directory("declared-absent");
    writeFileSync(join(declaredAbsent, "package.json"), JSON.stringify({ name: "fixture" }));
    assert.equal(resolveVersion(declaredAbsent), "version=26\n");

    const invalid = directory("invalid");
    writeFileSync(join(invalid, "package.json"), '{"engines":');
    const invalidResult = execute(invalid);
    assert.notEqual(invalidResult.status, 0);
    assert.match(invalidResult.stderr, /Invalid package\.json/);
    assert.equal(readFileSync(join(invalid, "github-output"), "utf8"), "");

    const explicit = directory("explicit");
    assert.equal(resolveVersion(explicit, "lts/*"), "version=lts/*\n");

    // Reject trailing-LF and embedded-CR before trimming across input, package.json, and .nvmrc.
    for (const { label, bad } of [
      { label: "trailing-lf", bad: "24\n\n" },
      { label: "embedded-cr", bad: "24\r26" },
      { label: "multiline", bad: "24\n26" },
    ]) {
      const reqBad = execute(explicit, bad);
      assert.notEqual(reqBad.status, 0, `input ${label} must fail`);
      assert.match(reqBad.stderr, /Invalid multiline Node\.js version/, `input ${label}`);

      const pkgBadDir = directory(`pkg-${label}`);
      writeFileSync(join(pkgBadDir, "package.json"), JSON.stringify({ engines: { node: bad } }));
      const pkgBad = execute(pkgBadDir);
      assert.notEqual(pkgBad.status, 0, `package.json ${label} must fail`);
      assert.match(pkgBad.stderr, /Invalid multiline Node\.js version/, `package.json ${label}`);
    }
    const nvmrcCr = directory("nvmrc-cr");
    writeFileSync(join(nvmrcCr, ".nvmrc"), "24\r26\n");
    const nvmrcCrResult = execute(nvmrcCr);
    assert.notEqual(nvmrcCrResult.status, 0);
    assert.match(nvmrcCrResult.stderr, /Invalid multiline Node\.js version/);
  },
);

await test(
  "baseline checks shell outside scripts, trimmed composite Bash, empty tool env fallback, and contextual YAML errors",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track("tools/has spaces.sh", "#!/bin/sh\necho $1\n");
    track("bin/check", "#!/usr/bin/env bash\necho $1\n");
    // Non-composite action and non-shell composite step are skipped cleanly.
    track(".github/actions/js/action.yml", "runs:\n  using: node24\n  main: index.js\n");
    track(
      ".github/actions/non-shell/action.yml",
      `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@${"a".repeat(40)}\n    - shell: python\n      run: print(1)\n`,
    );
    // Leading whitespace and an absolute shell path must still be checked by shellcheck.
    const action =
      "runs:\n  using: composite\n  steps:\n    - shell: '  /bin/sh -e {0}'\n      run: |\n";
    track(".github/actions/nested/action.yaml", `${action}        echo $1\n`);
    const workflow = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n";
    track(".github/workflows/ci.yml", `${workflow}      - run: echo $1\n`);
    const shell = run(1);
    assert.match(shell, /In tools\/has spaces\.sh line 2:[^\n]*\n[^\n]*\n[^\n]*SC2086/);
    assert.match(shell, /In bin\/check line 2:[^\n]*\n[^\n]*\n[^\n]*SC2086/);
    assert.match(
      shell,
      /nested\/action\.yaml: step 1\n\$ shellcheck -s sh -\s+In - line 1:[^\n]*\n[^\n]*\n[^\n]*SC2086/,
    );
    assert.match(shell, /ci\.yml:.*SC2086/);
    track("tools/has spaces.sh", '#!/bin/sh\necho "$1"\n');
    track("bin/check", '#!/usr/bin/env bash\necho "$1"\n');
    track(".github/actions/nested/action.yaml", `${action}        echo "$1"\n`);
    track(".github/workflows/ci.yml", `${workflow}      - run: echo "$1"\n`);
    // Empty/whitespace-only tool env overrides must fall back to default binaries.
    track("tools/example.py", "value = 1\n");
    run(0, { SHELLCHECK: "   ", ACTIONLINT: "", RUFF: "\t" });
    assert.match(run(1, { SHELLCHECK: "/missing/shellcheck" }), /ENOENT/);
    assert.match(run(1, { ACTIONLINT: "/missing/actionlint" }), /ENOENT/);
    assert.match(run(1, { RUFF: "/missing/ruff" }), /\/missing\/ruff ENOENT/);

    // Contextual error reporting for invalid composite runs, invalid fromJSON, and parseShell errors.
    track(
      ".github/workflows/bad-json.yml",
      "on: push\njobs:\n  broken:\n    runs-on: ${{ fromJSON('[not-json]') }}\n    steps:\n      - run: echo ok\n",
    );
    track(
      ".github/workflows/bad-shell.yml",
      "on: push\njobs:\n  broken:\n    runs-on: [self-hosted, Linux, home-linux-isolated]\n    steps:\n      - run: if [ a = b ]; then echo unclosed\n",
    );
    track(".github/actions/bad/action.yml", "name: broken\n");
    const errors = run(1);
    assert.match(errors, /\.github\/actions\/bad\/action\.yml: missing runs/);
    assert.match(errors, /\.github\/workflows\/bad-json\.yml: broken: invalid runs-on fromJSON/);
    assert.match(errors, /\.github\/workflows\/bad-shell\.yml: broken step 1: shell parse error/);
  },
);

await test(
  "arch-neutral home Linux jobs select downloads and Docker platforms per step",
  options,
  (t) => {
    const fixture = checkout(t);
    const { track, run } = fixture;
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    const mixed = `\${{ github.event.repository.private && fromJSON('["self-hosted","macOS","ARM64"]') || fromJSON('${JSON.stringify(labels)}') }}`;
    /** @param {string | string[] | Record<string, unknown>} runner @param {object[]} steps @param {Record<string, unknown>} [extra] @param {Record<string, unknown>} [job] @param {string} [name] */
    function workflow(runner, steps, extra = {}, job = {}, name = "tools") {
      const file = `.github/workflows/${name}.yml`;
      track(
        file,
        JSON.stringify({
          on: "push",
          ...extra,
          jobs: { tools: { "runs-on": runner, ...job, steps } },
        }),
      );
      return file;
    }
    const curl = "curl -fsSL https://example.org/tool-linux-amd64.tar.gz";
    const wget = "wget https://example.org/x86_64/tool";
    const docker = "docker run --platform linux/amd64 image";
    const arm = "curl -fsSL https://example.org/tool-linux-arm64.tar.gz";
    const switched = `case "$(uname -m)" in\n  x86_64) ${curl} ;;\n  aarch64) ${arm} ;;\nesac`;
    const x86Url = "https://example.org/tool-linux-amd64.tar.gz";
    const otherUrl = "https://example.org/tool";
    const rejected = [
      curl,
      wget,
      "curl https://example.org/${{ env.VERSION }}/tool_linux_amd64.zip",
      `echo "$(uname -m)"\n${curl}`,
      `${switched}\n${curl}`,
      `case "$(uname -m)" in x86_64) ${curl} ;; esac`,
      `case "$(uname -m)" in arm64) ${arm} ;; *) ${curl} ;; esac`,
      `if [ "$(uname -m)" = arm64 ]; then ${arm}; else ${curl}; fi`,
      `if ${curl}; then echo downloaded; fi`,
      `if [ "$(uname -m)" = x86_64 ]; then echo x86; elif ${wget}; then echo downloaded; fi`,
      `case "$(uname -m)" in a*) ${curl} ;; aarch64) echo ARM ;; esac`,
      `case "$(dpkg --print-architecture)" in a?m64) ${wget} ;; arm64) echo ARM ;; esac`,
      `url=https://example.org/tool-linux-amd64.tar.gz\ncurl -fsSL "$url"`,
      `url=${x86Url}\nif [ -f override ]; then url=${otherUrl}; fi\ncurl "$url"`,
      `if [ -f override ]; then url=${x86Url}; else url=${otherUrl}; fi\nwget "$url"`,
      'url=https://example.org/tool-amd64; if [ -f override ]; then curl "$url"; elif url=https://example.org/tool-arm64; then echo fallback; fi',
      `curl -O ${x86Url}`,
      `curl -fsSLo tool --url=${x86Url}`,
      `wget -O tool ${x86Url}`,
      docker,
      `sudo ${docker}`,
      "docker build --platform=linux/amd64 .",
    ].map((command, i) => ({
      file: workflow(labels, [{ run: switched }, { run: command }], {}, {}, `tools-${i}`),
      step: "tools step 2",
    }));
    // Object runs-on { group, labels } and workflow/job/step env precedence.
    rejected.push(
      {
        file: workflow(
          { group: "home", labels },
          [{ run: 'curl "$URL"' }],
          { env: { URL: x86Url } },
          {},
          "tools-group",
        ),
        step: "tools step 1",
      },
      {
        file: workflow(
          labels,
          [{ run: 'curl "$URL"' }],
          { env: { URL: otherUrl } },
          { env: { URL: x86Url } },
          "tools-job-env",
        ),
        step: "tools step 1",
      },
      {
        file: workflow(
          labels,
          [{ env: { ARCH: "${{ runner.arch }}" }, run: curl }],
          {},
          {},
          "tools-runner-arch",
        ),
        step: "tools step 1",
      },
      {
        file: workflow(
          labels,
          [{ env: { URL: x86Url }, run: 'wget "$URL"' }],
          {},
          {},
          "tools-step-env",
        ),
        step: "tools step 1",
      },
      { file: workflow(mixed, [{ run: curl }], {}, {}, "tools-mixed"), step: "tools step 1" },
    );
    assertArchitectureRejections(fixture, rejected);

    workflow(
      labels,
      [{ run: 'curl "$URL"' }],
      { env: { URL: x86Url } },
      { env: { URL: otherUrl } },
      "tools-job-env",
    );
    workflow(
      labels,
      [{ env: { URL: "${{ env.TARGET }}" }, run: 'curl "$URL"' }],
      { env: { TARGET: x86Url } },
      { env: { URL: x86Url, TARGET: otherUrl } },
      "tools-step-env",
    );
    workflow(labels, [
      { run: switched },
      { run: `if [ "$(dpkg --print-architecture)" = amd64 ]; then ${wget}; else ${arm}; fi` },
      { run: `arch=$(uname -m)\ncase "$arch" in x86_64) ${curl} ;; aarch64) ${arm} ;; esac` },
      { run: `case "$(uname -m)" in aarch64) ${arm} ;; a*) ${curl} ;; esac` },
      { run: `if [ "$(uname -m)" = aarch64 ]; then ${arm}; elif ${curl}; then echo x86; fi` },
      {
        run: `if [ -f override ]; then echo override; elif [ "$(uname -m)" = x86_64 ]; then ${curl}; else ${arm}; fi`,
      },
      { run: `curl https://example.org/tool; echo "https://example.org/tool-amd64"` },
      { run: `url=https://example.org/tool-amd64\necho "$url"\n${arm}` },
      { run: `url=${x86Url}\nurl=${otherUrl}\ncurl "$url"` },
      {
        run: `url=${x86Url}\nif [ "$(uname -m)" = aarch64 ]; then url=${otherUrl}; else echo x86; fi\ncurl "$url"`,
      },
      { run: `curl -H ${x86Url} -e ${x86Url} -A ${x86Url} -d ${x86Url} -o ${x86Url} ${otherUrl}` },
      {
        run: `curl --header ${x86Url} --referer ${x86Url} --user-agent ${x86Url} --data-raw ${x86Url} --output ${x86Url} ${otherUrl}`,
      },
      { run: `wget -O ${x86Url} --referer ${x86Url} --header ${x86Url} -U ${x86Url} ${otherUrl}` },
      { run: `echo "${docker}"` },
      { run: 'curl "https://example.org/tool-$(uname -m)"' },
      { run: "curl https://example.org/tool-${{ runner.arch == 'X64' && 'amd64' || 'arm64' }}" },
      { if: "runner.arch == 'X64'", run: docker },
      { run: `# ${curl}\necho amd64` },
      { run: "docker buildx build --platform linux/amd64,linux/arm64 ." },
      { run: "curl https://example.org/tool && echo amd64" },
    ]);
    const pinned = [[...labels, "X64"], [...labels, "ARM64"], "ubuntu-latest"];
    for (const [i, runner] of pinned.entries()) {
      workflow(runner, [{ run: curl }, { run: docker }], {}, {}, `tools-pinned-${i}`);
    }
    run(0);
  },
);

await test(
  "home runner checks direct wrappers, URL interpolation, guards, composite actions, and case globs",
  options,
  (t) => {
    const fixture = checkout(t);
    const { track, run } = fixture;
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    /** @param {object[]} steps @param {string} [name] */
    const workflow = (steps, name = "advanced") => {
      const file = `.github/workflows/${name}.yml`;
      track(file, JSON.stringify({ on: "push", jobs: { adv: { "runs-on": labels, steps } } }));
      return file;
    };
    const curl = "curl -fsSL https://example.org/tool-linux-amd64.tar.gz";
    const arm = "curl -fsSL https://example.org/tool-linux-arm64.tar.gz";
    const docker = "docker run --platform linux/amd64 image";

    const failingSteps = [
      { run: `sudo -u root -E -- ${docker}` },
      { run: `sudo -Eu root ${docker}` },
      { run: `sudo -E ${curl}` },
      { run: 'cmd=/usr/bin/cu; command -p -- "${cmd}rl/" https://example.org/amd64' },
      { run: `command -p -- ${curl}` },
      { run: `command -- ${curl}` },
      { run: `command -u ${curl}` },
      { run: `env -i -u FOO BAR=1 ${curl}` },
      { run: `env -iu FOO ${curl}` },
      { run: `sudo -R /chroot ${curl}` },
      { run: `sudo --chroot /chroot ${curl}` },
      { run: `env -a mycurl ${curl}` },
      { run: `if test -f flag; then t=one; else t=two; fi; env TOKEN="$t" ${curl}` },
      { run: `sudo -u root env -u X command -- ${docker}` },
      {
        run: 'if [ -f flag ]; then opt="-o"; else opt="https://example.org/tool-arm64.tar.gz"; fi; curl "$opt" https://example.org/tool-amd64.tar.gz',
      },
      {
        run: 'if [ -f flag ]; then opt="--"; else opt="-s"; fi; curl "$opt" --output https://example.org/tool-amd64.tar.gz https://example.org/tool-arm64.tar.gz',
      },
      {
        run: 'if [ -f foo ]; then version=v1; else version=v2; fi; curl "https://example.org/$version/tool-arm64.tar.gz"',
      },
      {
        run: 'if [ -f foo ]; then version=v1; else version=v2; fi; arch=arm64; url="https://example.org/$version/tool-$arch.tar.gz"; curl "$url"',
      },
      ...['--platform "$plat"', '"--platform=$plat"'].map((option) => ({
        run: `if [ -f flag ]; then plat=linux/amd64; else plat=linux/arm64; fi; docker build ${option} .`,
      })),
      { run: 'export URL=https://example.org/tool-linux-amd64.tar.gz; curl -fsSL "$URL"' },
      { run: 'readonly URL=https://example.org/tool-linux-amd64.tar.gz; curl -fsSL "$URL"' },
      {
        run: 'if [ -f flag ]; then arch=amd64; else arch=arm64; fi\ncurl "https://example.org/tool-${arch}.tar.gz"',
      },
      {
        run: 'if [ -f flag ]; then arch=arm64; fi\ncurl "https://example.org/tool-${arch:-amd64}.tar.gz"',
      },
      { run: 'curl "https://example.org/download?os=linux&arch=x64"' },
      { run: 'curl "https://example.org/release#linux-x86-64"' },
      { run: "wget https://example.org/tool-x86-64.bin" },
      { run: "curl https://example.org/tool-linux-x64.tar.gz" },
      { run: "curl https://example.org/amd640/x64" },
      { run: "curl https://example.org/amd64_foo" },
      { run: "curl https://example.org/x86-64.tar.gz" },
      { run: "curl HTTPS://EXAMPLE.ORG?AMD64" },
      { run: `if [ "$(uname -m)" != x86_64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if ! [ "$(uname -m)" = x86_64 ]; then ${curl}; else ${arm}; fi` },
      { if: "runner.arch == 'X64' || github.event_name == 'push'", run: docker },
      { if: "!(runner.arch == 'X64')", run: docker },
      // Compound tests and nonliteral operands cannot select one branch.
      { run: `if [[ "$RUNNER_ARCH" == ARM64 && -n "$TOKEN" ]]; then ${arm}; else ${curl}; fi` },
      { run: `if [[ "$RUNNER_ARCH" == ARM64 || -n "$TOKEN" ]]; then ${arm}; else ${curl}; fi` },
      { run: `if [ "$RUNNER_ARCH" = "ARM64" -a -n "$TOKEN" ]; then ${arm}; else ${curl}; fi` },
      { run: `if [ "$(uname -m)" = aarch64 -a -n "$TOKEN" ]; then ${arm}; else ${curl}; fi` },
      { run: `if [[ "$RUNNER_ARCH" == *ARM* ]]; then ${arm}; else ${curl}; fi` },
      { run: `if [[ "$RUNNER_ARCH" == "$WANTED" ]]; then ${arm}; else ${curl}; fi` },
      { run: `if [ "$RUNNER_ARCH" = ARM64 ]]; then ${arm}; else ${curl}; fi` },
      { run: `if [ '$(uname -m)' = aarch64 ]; then ${arm}; else ${curl}; fi` },
      { run: `if [ release-arch = arm64 ]; then ${arm}; else ${curl}; fi` },
      {
        run: `arch=ARM64; if [[ "$RUNNER_ARCH" == "\${arch:=amd64}" ]]; then ${arm}; else ${curl}; fi`,
      },
      { run: `case "$(uname -m)" in "a*") ${arm} ;; *) ${curl} ;; esac` },
      { run: `case "$(uname -m)" in 'a*') ${arm} ;; *) ${curl} ;; esac` },
      {
        env: { ARCH: "amd64" },
        run: 'curl "https://example.org/tool_${{ env.ARCH }}_linux.tar.gz"',
      },
      { run: 'curl "https://example.org/tool-${MISSING_ARCH:-amd64}.tar.gz"' },
      { run: 'arch=amd64; curl "https://example.org/tool-${MISSING_ARCH:-$arch}.tar.gz"' },
      {
        run: 'if [ -f flag ]; then url=https://example.org/a; else url=https://example.org/b; fi; curl --url="$url"',
      },
      {
        run: 'if [ -f flag ]; then url=https://example.org/a; else url=https://example.org/b; fi; curl --expand-url="$url"',
      },
      {
        run: 'if [ -f flag ]; then out=one.tar.gz; else out=two.tar.gz; fi; curl -o"$out" https://example.org/tool-amd64.tar.gz',
      },
      { run: "curl --expand-url=https://example.org/tool-amd64.tar.gz" },
      {
        run: 'if [ -f flag ]; then opt=--platform=linux/amd64; else opt=--platform=linux/arm64; fi; docker build "$opt" .',
      },
      {
        run: 'if [ -f flag ]; then opt=--platform=linux/amd64; else opt=--platform=linux/arm64; fi; alias="$opt"; docker build "$alias" .',
      },
      { run: "docker build --platform=Linux/AMD64/V3 ." },
      { run: "docker run --platform LINUX/X86_64 image" },
      {
        run: 'if test -f flag; then opt=--platform=linux/amd64/v2; else opt=--platform=linux/arm64; fi; docker build "$opt" .',
      },
      {
        run: 'if [ -f flag ]; then plat=linux/amd64; else plat=linux/arm64; fi; opt="--platform=$plat"; docker build "$opt" .',
      },
    ];
    track(
      ".github/actions/fetch/action.yml",
      `name: Fetch tool\ndescription: Test fixture\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: ${curl}\n`,
    );
    assertArchitectureRejections(fixture, [
      ...failingSteps.map((step, i) => ({
        file: workflow([step], `advanced-${i}`),
        step: "adv step 1",
      })),
      {
        file: workflow([{ uses: "./.github/actions/fetch" }]),
        step: "adv step 1 -> .github/actions/fetch/action.yml step 1",
      },
    ]);
    // Guarded composite action call passes.
    workflow([{ if: "success() && runner.arch == 'X64'", uses: "./.github/actions/fetch" }]);
    run(0);
    // Arch-switched composite action passes.
    track(
      ".github/actions/fetch/action.yml",
      `name: Fetch tool\ndescription: Test fixture\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        if [ "$(uname -m)" != aarch64 ]; then ${curl}; else ${arm}; fi\n`,
    );

    workflow([
      { uses: "./.github/actions/fetch" },
      {
        run: 'if [ -f flag ]; then out=one.tar.gz; else out=two.tar.gz; fi; curl -o "$out" https://example.org/tool-arm64.tar.gz; curl --output="$out" https://example.org/tool-arm64.tar.gz; curl -o"$out" https://example.org/tool-arm64.tar.gz; wget -O"$out" https://example.org/tool-arm64.tar.gz',
      },
      {
        run: 'if [ -f flag ]; then tag=preview; image=worker; else tag=stable; image=api; fi; docker build -t "$tag" -t "app:ci--platform-$tag" -t "--platform-tag-$tag" .; docker run "$image"',
      },
      ...[
        { probe: '"$(uname -m)"', x64: "x86_64", arm64: "aarch64" },
        { probe: '"${RUNNER_ARCH}"', x64: "X64", arm64: "ARM64" },
        { probe: '"$(dpkg --print-architecture)"', x64: "amd64", arm64: "arm64" },
      ].map(({ probe, x64, arm64 }) => ({
        run: `case ${probe} in
  ${x64}) go_arch=amd64 ;;
  ${arm64}) go_arch=arm64 ;;
  *) exit 1 ;;
esac
GH_VERSION=2.86.0
gh_archive="gh_\${GH_VERSION}_linux_\${go_arch}.tar.gz"
curl -fsSLO "https://github.com/cli/cli/releases/download/v\${GH_VERSION}/\${gh_archive}"`,
      })),
      { run: `command -v curl ${curl}\ncommand -V docker ${docker}\ncommand -pv curl ${curl}` },
      { run: "curl https://example.org/box64/tool\ncurl https://example.org/x640/tool" },
      { run: "curl https://amd64.example.org/arm64" },
      { run: "curl https://example.org/prefixamd64" },
      { run: "curl https://example.org/amd640" },
      { run: 'curl "https://example.org/foo bar/amd64"' },
      { run: "wget --expand-url=https://example.org/amd64" },
      { run: `if [ "$(uname -m)" != aarch64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if ! [ "$(uname -m)" = aarch64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if [[ ! "$(uname -m)" == aarch64 ]]; then ${curl}; else ${arm}; fi` },
      { run: `if test "$(uname -m)" = aarch64; then ${arm}; else ${curl}; fi` },
      { run: `if test "$(arch)" = aarch64; then ${arm}; else ${curl}; fi` },
      { run: `if test "$(uname -m)" = "\${arch:-"aarch64"}"; then ${arm}; else ${curl}; fi` },
      { if: "success() && runner.arch == 'X64'", run: docker },
      {
        if: "${{ (github.event_name == 'push' || github.event_name == 'pull_request') && (runner.arch == 'X64') }}",
        run: docker,
      },
      { run: `case "$(uname -m)" in "aarch"*) ${arm} ;; *) ${curl} ;; esac` },
      {
        run: 'url=https://example.org/ok\nurl=https://example.org/tool-amd64 echo hi\ncurl "$url"',
      },
      { run: `if [ "\${{ runner.arch }}" = ARM64 ]; then ${arm}; else ${curl}; fi` },
      { run: 'VAR=amd64\necho "$VAR"\ncurl "https://example.org/$$VAR"' },
      { run: 'arch=vamd64; curl "https://example.org/tool-${arch#v}"' },
      { run: "docker run my-image -- --platform linux/amd64" },
      { run: "docker buildx build --platform=linux/amd64/v3,linux/arm64 ." },
      { run: "wget --base https://example.org/amd64/ https://example.org/arm64/tool" },
      {
        run: `if test -f flag; then arg=first; else arg=second; fi
${[
  "output-dir",
  "max-time",
  "connect-timeout",
  "connect-to",
  "form-string",
  "oauth2-bearer",
  "cacert",
  "key",
  "proto",
  "proto-redir",
]
  .map((option) => `curl --${option} "$arg" https://example.org/tool`)
  .join("\n")}`,
      },
    ]);
    run(0);
  },
);

await test(
  "home runner checks only Bash and sh using step, job, and workflow shell precedence",
  options,
  (t) => {
    const fixture = checkout(t);
    const { track, run } = fixture;
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    const python = "if True:\n    print('ok')\n";
    const bash = "curl https://example.org/tool-amd64";
    /** @param {string} name @param {Record<string, object>} jobs */
    function workflow(name, jobs) {
      const file = `.github/workflows/${name}.yml`;
      track(
        file,
        JSON.stringify({
          on: "push",
          defaults: { run: { shell: "python" } },
          jobs: Object.fromEntries(
            Object.entries(jobs).map(([id, job]) => [id, { "runs-on": labels, ...job }]),
          ),
        }),
      );
      return file;
    }
    workflow("shells", {
      workflowDefault: { steps: [{ run: python }, { run: python, shell: "python" }] },
      stepOverride: {
        defaults: { run: { shell: "bash" } },
        steps: [{ run: python, shell: "python" }],
      },
    });
    run(0);
    assertArchitectureRejections(fixture, [
      {
        file: workflow("shells-job-default", {
          tools: { defaults: { run: { shell: "bash" } }, steps: [{ run: bash }] },
        }),
        step: "tools step 1",
      },
      ...["bash", "sh"].map((shell) => ({
        file: workflow(`shells-${shell}`, {
          tools: { steps: [{ run: bash, shell: `/bin/${shell} -e {0}` }] },
        }),
        step: "tools step 1",
      })),
    ]);
  },
);

await test(
  "home runner tracks scalar shell values across declarations, case continuations, and process scopes",
  options,
  (t) => {
    const fixture = checkout(t);
    const { track, run } = fixture;
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    /** @param {object[]} steps @param {string} [name] */
    function workflow(steps, name = "values") {
      const file = `.github/workflows/${name}.yml`;
      const env = { ARCH: "amd64", PLATFORM: "arm64", URL: "https://example.org/tool-amd64" };
      track(
        file,
        JSON.stringify({ on: "push", env, jobs: { tools: { "runs-on": labels, steps } } }),
      );
      return file;
    }
    const x86 = "https://example.org/tool-amd64";
    const arm = "https://example.org/tool-arm64";
    const download = 'curl "$url"';
    const guard = `then curl ${arm}; else curl ${x86}; fi`;
    const rejected = [
      ...["declare", "typeset"].map((decl) => ({ run: `${decl} url=${x86}\n${download}` })),
      { run: `fetch() { local url=${x86}; ${download}; }\nfetch` },
      { run: `fetch() { local url=${x86}; local -p url; ${download}; }\nfetch` },
      { run: `url=${x86}\nfetch() { local url+="$url"; ${download}; }\nfetch` },
      { run: `url=${arm}\nfetch() { url=${x86}; }\nfetch\n${download}` },
      { run: `case "$(uname -m)" in aarch64) : ;& x86_64) curl ${x86} ;; esac` },
      { run: `case "$(uname -m)" in aarch64) : ;;& x86_64) : ;; a*) curl ${x86} ;; esac` },
      { run: `url=${arm}\ncase "$MODE" in prime) url=${x86} ;& fetch) ${download} ;; esac` },
      {
        run: `url=${arm}\ncase "$MODE" in prime) url=${x86} ;;& skip) : ;; p*) ${download} ;; esac`,
      },
      ...["[[:upper:]]*", "[[:upper:]_]*", "[[:upper:][:digit:]]*"].map((pattern) => ({
        run: `case "$(uname -m)" in ${pattern}) : ;; *) curl ${x86} ;; esac`,
      })),
      { run: `url=https://example.org/tool-\nurl+=amd64\n${download}` },
      {
        run: `url=https://example.org/tool-\nif test -f flag; then arch=amd64; else arch=arm64; fi\nurl+="$arch"\n${download}`,
      },
      {
        run: 'if test -f flag; then arch=amd64; else arch=arm64; fi\nflag=--platform=linux/\nflag+="$arch"\ndocker build "$flag" .',
      },
      ...[
        `(url=${arm})`,
        `echo "$(url=${arm}; printf %s "$url")"`,
        `echo "$(( $(url=${arm}; printf '%s' 1) + 1 ))"`,
        `cat <(url=${arm}; printf %s "$url")`,
        `{ url=${arm}; printf %s "$url"; } | cat`,
        `coproc { url=${arm}; printf '%s' "$url"; }`,
        `while test -f pending; do url=${arm}; done`,
        `for item in *.tar; do url=${arm}; echo "$item"; done`,
        `test -f flag && url=${arm}`,
        `test -f flag || url=${arm}`,
      ].map((line) => ({ run: `url=${x86}\n${line}\n${download}` })),
      { run: `url=${arm}\nfor _ in 1 2; do ${download}; url=${x86}; done` },
      { run: `url=${arm}\nfor _ in 1 2; do for _ in 1 2; do ${download}; url=${x86}; done; done` },
      {
        run: `for _ in 1 2; do url=${arm}; for _ in 1 2; do ${download}; url=${x86}; done; done`,
      },
      { run: `url=${arm}\nuntil test -f done; do ${download}; url=${x86}; done` },
      { run: `if test "$ARCH" = aarch64; ${guard}`, env: { ARCH: "$(uname -m)" } },
      { run: `ARCH='$(uname -m)'\nif test "$ARCH" = aarch64; ${guard}` },
      { run: "curl 'https://example.org/tool-${{ env.ARCH }}'", env: { ARCH: "amd64" } },
      {
        run: "ARCH=arm64\nprintf '%s\\n' \"$ARCH\"\ncurl 'https://example.org/tool-${{ env.ARCH }}'",
        env: { ARCH: "amd64" },
      },
      { run: "curl $'https://example.org/tool-${{ env.ARCH }}\\x36\\x34'", env: { ARCH: "amd" } },
      {
        run: 'curl "https://example.org/tool-${{ env.ARCH }}"\necho "`printf %s \'\\$ and a long literal printed from a backtick substitution\'`"',
      },
      { run: 'curl "$URL"', env: { URL: "${{ env.URL }}" } },
      {
        run: 'curl "$URL"',
        env: { URL: "https://example.org/tool-${{ env.ARCH }}", ARCH: "arm64" },
      },
      { run: 'curl "https://example.org/tool-${MISSING_ARCH-amd64}"' },
      { run: 'curl "https://example.org/tool-${ARCH:-amd64}"', env: { ARCH: "" } },
    ];
    assertArchitectureRejections(
      fixture,
      rejected.map((step, i) => ({
        file: workflow([step], `values-${i}`),
        step: "tools step 1",
      })),
    );

    workflow([
      {
        run: `url=${arm}\nfetch() { local url=${x86}; printf '%s\\n' "$url"; }\nfetch\n${download}`,
      },
      {
        run: `url=${arm}\nfetch() { declare url=${x86}; printf '%s\\n' "$url"; }\nfetch\n${download}`,
      },
      ...["declare", "typeset"].map((decl) => ({
        run: `url=${x86}\nfetch() { ${decl} url; curl "\${url:-${arm}}"; }\nfetch\nprintf '%s\\n' "$url"`,
      })),
      {
        run: `url=${x86}/\nfetch() { local url+=${arm}; ${download}; }\nfetch\nprintf '%s\\n' "$url"`,
      },
      {
        run: `case "$(uname -m)" in aarch64) url=https://example.org/ ;& x86_64) url+=tool-arm64 ;; esac\n${download}`,
      },
      {
        run: `case "$(uname -m)" in aarch64) url=${arm} ;;& x86_64) curl ${x86} ;; esac\n${download}`,
      },
      {
        run: `echo "it's ok"\n# don't mistake comment quotes for shell quotes\nif test '\${{ runner.arch }}' = ARM64; ${guard}`,
      },
      {
        run: `if test "$ARCH" = ARM64; ${guard}`,
        env: { ARCH: "${{ runner.arch }}" },
      },
      {
        run: 'curl "$URL"',
        env: { URL: "https://example.org/tool-${{ env.PLATFORM }}", PLATFORM: "amd64" },
      },
      { run: 'curl "https://example.org/tool-${ARCH-amd64}"', env: { ARCH: "" } },
      {
        run: `[ "$(uname -m)" = x86_64 ] && curl ${x86}\n[ "$(uname -m)" != x86_64 ] || curl ${x86}`,
      },
      {
        run: "ARCH=amd64\nprintf '%s\\n' \"$ARCH\"\ncurl 'https://example.org/tool-${{ env.ARCH }}'",
        env: { ARCH: "arm64" },
      },
      {
        run: `if test "\${{ runner.arch }}" = ARM64; ${guard}`,
        env: { RUNNER_ARCH: "amd64" },
      },
      {
        run: `${"for _ in 1; do ".repeat(20)}x=1; printf '%s\\n' "$x"; ${"done; ".repeat(20)}`,
      },
    ]);
    run(0);

    const openLoops = Array.from({ length: 20 }, (_, i) => `v${i}=a; for _ in 1 2; do`).join(" ");
    const closeLoops = Array.from(
      { length: 20 },
      (_, i) => `v${19 - i}=b; printf '%s\\n' "$v${19 - i}"; done;`,
    ).join(" ");
    workflow([{ run: `${openLoops} :; ${closeLoops}` }], "budget");
    assert.match(run(1), /shell analysis exceeded 50000 AST visits/);
  },
);

await test(
  "home runner reports independent workflow failures and actionlint together",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const workflow =
      "on: push\njobs:\n  tools:\n    runs-on: [self-hosted, Linux, home-linux-isolated]\n    steps:\n      - run: curl https://example.org/tool-amd64\n";
    track(".github/workflows/first.yml", workflow);
    track(".github/workflows/second.yml", workflow);
    track(".github/workflows/typo.yml", workflow.replace("  tools:", "  typo:\n    unknown: true"));
    const log = run(1);
    for (const file of ["first", "second"]) {
      assert.ok(log.includes(`${file}.yml: tools step 1: home-linux-isolated`), log);
    }
    assert.match(log, /typo\.yml:.*unexpected key "unknown"/);

    const action = ".github/actions/invalid/action.yml";
    track(action, "runs: [\n");
    assert.match(run(1), /invalid\/action\.yml: invalid YAML/);
    rmSync(join(cwd, action));
    symlinkSync("missing.yml", join(cwd, action));
    const missing = run(1);
    assert.match(missing, /ENOENT:.*invalid\/action\.yml/);
    assert.doesNotMatch(missing, /invalid\/action\.yml: invalid YAML/);
  },
);

await test(
  "the actionlint queue exception covers only validated queue: max sections in npm-version.yml and pi-canary.yml",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    const version = ".github/workflows/npm-version.yml";
    const workflow =
      "on: push\nconcurrency:\n  group: npm-version\n  cancel-in-progress: false\n  queue: max\n" +
      "jobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    const canary = ".github/workflows/pi-canary.yml";
    const canaryWorkflow =
      "on: workflow_dispatch\nconcurrency:\n  group: pi-release-canary\n  cancel-in-progress: false\n  queue: max\n" +
      "jobs:\n  qualify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    track(canary, canaryWorkflow);
    track(version, workflow);
    run(0);
    track(version, workflow.replace("  cancel-in-progress: false\n", ""));
    run(0);
    track(version, workflow.replace("queue: max", "queue: typo"));
    track(canary, canaryWorkflow.replace("cancel-in-progress: false", "cancel-in-progress: true"));
    const invalidVersion = run(1);
    assert.match(invalidVersion, /npm-version\.yml:.*unexpected key "queue"/);
    assert.match(invalidVersion, /pi-canary\.yml:.*unexpected key "queue"/);
    track(version, workflow.replace("cancel-in-progress: false", "cancel-in-progress: true"));
    track(canary, canaryWorkflow.replace("queue: max", "queue: typo"));
    const invalidCanary = run(1);
    assert.match(invalidCanary, /npm-version\.yml:.*unexpected key "queue"/);
    assert.match(invalidCanary, /pi-canary\.yml:.*unexpected key "queue"/);
    track(
      version,
      workflow.replace(
        "    steps:",
        "    concurrency:\n      group: job\n      queue: typo\n    steps:",
      ),
    );
    track(canary, canaryWorkflow);
    track(".github/workflows/ci.yaml", workflow);
    const unrelated = run(1);
    assert.match(unrelated, /npm-version\.yml:.*unexpected key "queue"/);
    assert.match(unrelated, /ci\.yaml:.*unexpected key "queue"/);
  },
);

await test(
  "baseline checks nested Cargo workspaces once, reports fmt+clippy concurrently with finite timeout, and runs both Ruff checks",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    const workspace =
      '[workspace]\nmembers = ["lib"]\nresolver = "2"\n[workspace.lints.rust]\nunsafe_code = "forbid"\n';
    track("native/Cargo.toml", workspace);
    const manifest = '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n';
    const inherited = `${manifest}[lints]\nworkspace = true\n`;
    track("native/lib/Cargo.toml", inherited);
    // Unformatted AND unused variable: both cargo fmt and cargo clippy diagnostics appear in one pass.
    track("native/lib/src/lib.rs", "pub fn example() { let unused = 1; }\n");
    execFileSync("cargo", ["generate-lockfile", "--offline"], {
      cwd: join(cwd, "native"),
      env: hermeticEnv(),
    });
    execFileSync("git", ["add", "native/Cargo.lock"], { cwd });
    track("tools/unused.py", "import sys\n");
    track("tools/format.py", "value=1\n");
    const both = run(1);
    assert.match(both, /cargo fmt/);
    assert.match(both, /unused variable/);
    assert.match(both, /F401/);
    assert.match(both, /would be reformatted/i);

    track("native/lib/src/lib.rs", "pub fn example() {}\n");
    track("tools/unused.py", 'import sys\n\nsys.stdout.write("ok")\n');
    track("tools/format.py", "value = 1\n");
    for (const override of ["", "[lints]\n", '[lints.rust]\nunsafe_code = "allow"\n']) {
      track("native/lib/Cargo.toml", manifest + override);
      assert.match(run(1), /native\/lib\/Cargo\.toml: set \[lints\] workspace = true/);
    }
    track("native/lib/Cargo.toml", `lints = { workspace = true }\n${manifest}`);
    track("native/Cargo.toml", `${workspace}[workspace.lints.cargo]\nnonexistent_lint = "deny"\n`);
    assert.match(run(1), /warnings are denied by `build.warnings`/);
    track("native/Cargo.toml", workspace);
    const log = run(0);
    assert.deepEqual(log.match(/^\$ cargo fmt .*$/gm), ["$ cargo fmt --all --check"]);
    assert.deepEqual(log.match(/^\$ cargo clippy .*$/gm), [
      "$ cargo clippy --locked --workspace --all-targets -- -D warnings",
    ]);
  },
);

await test(
  "baseline drains piped output over a pipe buffer before exiting on a failed check",
  options,
  async (t) => {
    const { cwd, stage, track } = checkout(t);
    track("AGENTS.md", link);
    track("tools/example.py", "value = 1\n");
    const bin = join(cwd, "bin");
    mkdirSync(bin, { recursive: true });
    const fakeRuff = join(bin, "ruff");
    writeFileSync(
      fakeRuff,
      `#!/usr/bin/env node
if (process.argv[2] !== "check") {
  process.exit(0);
}
process.stdout.write("o".repeat(300000) + "\\nRUFF-STDOUT-TAIL\\n");
process.stderr.write("e".repeat(300000) + "\\nRUFF-STDERR-TAIL\\n");
process.exitCode = 1;
`,
    );
    chmodSync(fakeRuff, 0o755);
    stage();
    const result = await spawnCapture(process.execPath, [script], {
      cwd,
      env: hermeticEnv({ RUFF: fakeRuff }),
    });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(`${"o".repeat(300000)}\nRUFF-STDOUT-TAIL\n`));
    assert.ok(result.stderr.includes(`${"e".repeat(300000)}\nRUFF-STDERR-TAIL\n`));
    assert.ok(result.stderr.indexOf("RUFF-STDERR-TAIL") < result.stderr.indexOf("ruff exited 1"));
    writeFileSync(fakeRuff, "#!/usr/bin/env node\nprocess.kill(process.pid, 'SIGTERM');\n");
    const signalled = await spawnCapture(process.execPath, [script], {
      cwd,
      env: hermeticEnv({ RUFF: fakeRuff }),
    });
    assert.equal(signalled.status, 1);
    assert.ok(signalled.stderr.includes(`${fakeRuff} terminated by SIGTERM`), signalled.stderr);
  },
);

await test(
  "home runner checks each local composite invocation and stops action cycles",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];

    /** @param {readonly Record<string, unknown>[]} steps */
    function writeWorkflow(steps) {
      track(
        ".github/workflows/review.yml",
        JSON.stringify({ on: "push", jobs: { build: { "runs-on": labels, steps } } }),
      );
    }
    track(
      ".github/actions/fetch-arch/action.yml",
      [
        "name: fetch-arch",
        "description: fetch tool by architecture",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - shell: bash",
        '      run: curl -fsSL "https://example.org/tool-${ARCH}.tar.gz"',
        "",
      ].join("\n"),
    );
    writeWorkflow([
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "arm64" } },
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "amd64" } },
    ]);
    assert.match(run(1), /fetch-arch\/action\.yml step 1:.*home-linux-isolated/);

    // Self-recursive composite action still terminates cleanly without infinite recursion.
    track(
      ".github/actions/loop/action.yml",
      [
        "name: loop",
        "description: self-recursive composite action",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - uses: ./.github/actions/loop",
        "",
      ].join("\n"),
    );
    writeWorkflow([{ uses: "./.github/actions/loop" }]);
    run(0);

    writeWorkflow([
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "arm64" } },
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "aarch64" } },
    ]);
    run(0);
  },
);
