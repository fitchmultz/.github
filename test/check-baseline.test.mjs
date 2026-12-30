import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import { readRecord, records, spawnCapture, string } from "../scripts/common.mjs";

const script = fileURLToPath(new URL("../scripts/check-baseline.mjs", import.meta.url));
const baselineWorkflowPath = new URL("../.github/workflows/baseline.yml", import.meta.url);
const installed = existsSync(new URL("../node_modules/yaml", import.meta.url));
const options = { skip: !installed && "Runs in configuration after npm ci" };
const link = "https://fitchhub.com/standards/agent-baseline.md";
const compilerOptions = {
  strict: true,
  noUnusedLocals: true,
  noUnusedParameters: true,
  noImplicitReturns: true,
  noFallthroughCasesInSwitch: true,
  noImplicitOverride: true,
  noUncheckedIndexedAccess: true,
  exactOptionalPropertyTypes: true,
  noUncheckedSideEffectImports: true,
  forceConsistentCasingInFileNames: true,
  erasableSyntaxOnly: true,
  lib: ["es2024", "ESNext.Disposable"],
};

const scrubbedEnvKeys = [
  "SHELLCHECK",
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
  /** @param {string} path @param {string} content */
  function track(path, content) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
    execFileSync("git", ["add", "--force", "--", path], { cwd });
  }
  /** @param {number} expected @param {NodeJS.ProcessEnv} [env] @param {readonly string[]} [args] */
  function run(expected, env = {}, args = []) {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd,
      env: hermeticEnv(env),
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, expected, log);
    return log;
  }
  return { cwd, track, run };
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
    const { cwd, track } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
    const steps = records(readRecord(readRecord(workflow.jobs).baseline).steps);
    const command = string(
      steps.find((step) => step.name === "Install caller dependencies for type checking")?.run,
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
    assert.deepEqual(baselineWf.permissions, { contents: "read" });
    const inputs = readRecord(readRecord(readRecord(baselineWf.on).workflow_call).inputs);
    const nodeDesc = string(readRecord(inputs["node-version"]).description);
    assert.match(nodeDesc, /volta\.node\s*->\s*devEngines\.runtime\s+node\s*->\s*engines\.node/);

    const baseline = readRecord(readRecord(baselineWf.jobs).baseline);
    assert.equal(baseline["timeout-minutes"], 25);
    const steps = records(baseline.steps);
    for (const step of steps) {
      if (typeof step.uses === "string") {
        assert.match(step.uses, /@[0-9a-f]{40}$/, `unpinned action: ${step.uses}`);
      }
    }
    const rustStep = steps.find(
      (step) => step.name === "Add Rust checks to the selected toolchain",
    );
    assert.equal(
      string(rustStep?.if),
      "hashFiles('source/**/Cargo.toml', '!source/**/node_modules/**') != ''",
    );

    /** @param {unknown} expression */
    const normalize = (expression) => string(expression).replaceAll(/\s+/g, " ");
    const admission = normalize(baseline.if).slice(3, -2).trim();
    assert.ok(
      admission.startsWith(
        "toJSON(github.event.repository.private) == 'false' || ( github.event.repository.private == true &&",
      ),
    );
    const compatibility = readRecord(readWorkflow("pi-compatibility").jobs);
    for (const [id, value] of Object.entries(compatibility)) {
      const job = readRecord(value);
      const condition = normalize(job.if);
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
      compatibility: readRecord(compatibility.compatibility),
    })) {
      assert.equal(
        normalize(job.name),
        `\${{ (${admission}) && '${name}' || '${name} - CI not run (no admitted free runner)' }}`,
      );
    }
  },
);

await test(
  "baseline Node resolver handles BOM/CRLF/comments, precedence, AUTOMATION_NODE env, and rejects multiline/CR",
  options,
  async (t) => {
    const { cwd } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(parse(readFileSync(baselineWorkflowPath, "utf8")));
    const steps = records(readRecord(readRecord(workflow.jobs).baseline).steps);
    const resolveIndex = steps.findIndex((step) => step.name === "Resolve Node.js version");
    const command = string(steps[resolveIndex]?.run);
    const automationSetupIndex = steps.findIndex(
      (step) => step.name === "Use Node.js 26 for the baseline automation",
    );
    const automationInstallIndex = steps.findIndex(
      (step) => step.name === "Install the pinned quality tools",
    );
    assert.ok(automationSetupIndex >= 0 && automationSetupIndex < resolveIndex);
    assert.ok(automationInstallIndex >= 0 && automationInstallIndex < resolveIndex);
    assert.match(
      string(steps.find((step) => step.id === "automation_node")?.run),
      /AUTOMATION_NODE="\$\(command -v node\)"/,
    );
    const checkStep = steps.find((step) => step.name === "Check tracked sources");
    assert.equal(
      readRecord(checkStep?.env).AUTOMATION_NODE,
      "${{ steps.automation_node.outputs.node }}",
    );
    assert.equal(
      string(checkStep?.run),
      '"$AUTOMATION_NODE" ../automation/scripts/check-baseline.mjs',
    );
    assert.match(command, /"\$AUTOMATION_NODE" -e/);
    assert.doesNotMatch(command, /\b(?:python3|jq)\b/);

    /** @param {string} name @returns {string} */
    const directory = (name) => {
      const path = join(cwd, name);
      mkdirSync(path);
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
    assert.match(run(1), /SC2086/);
    track("tools/has spaces.sh", '#!/bin/sh\necho "$1"\n');
    track("bin/check", "#!/usr/bin/env bash\necho $1\n");
    assert.match(run(1), /SC2086/);
    track("bin/check", '#!/usr/bin/env bash\necho "$1"\n');
    // Non-composite action and non-shell composite step are skipped cleanly.
    track(".github/actions/js/action.yml", "runs:\n  using: node24\n  main: index.js\n");
    track(
      ".github/actions/non-shell/action.yml",
      "runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n    - shell: python\n      run: print(1)\n",
    );
    // Leading whitespace in composite step.shell must still be trimmed and checked by shellcheck.
    const action =
      "runs:\n  using: composite\n  steps:\n    - shell: '  bash -e {0}'\n      run: |\n";
    track(".github/actions/nested/action.yaml", `${action}        echo $1\n`);
    assert.match(run(1), /SC2086/);
    track(".github/actions/nested/action.yaml", `${action}        echo "$1"\n`);
    const workflow = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n";
    track(".github/workflows/ci.yml", `${workflow}      - run: echo $1\n`);
    assert.match(run(1), /SC2086/);
    track(".github/workflows/ci.yml", `${workflow}      - run: echo "$1"\n`);
    // Empty/whitespace-only tool env overrides must fall back to default binaries.
    run(0, { SHELLCHECK: "   ", ACTIONLINT: "", RUFF: "\t" });
    assert.match(run(1, { SHELLCHECK: "/missing/shellcheck" }), /ENOENT/);
    assert.match(run(1, { ACTIONLINT: "/missing/actionlint" }), /ENOENT/);

    // Contextual error reporting for invalid composite runs, invalid fromJSON, and parseShell errors.
    track(".github/actions/bad/action.yml", "name: broken\n");
    assert.match(run(1), /\.github\/actions\/bad\/action\.yml: missing runs/);
    track(".github/actions/bad/action.yml", "runs:\n  using: node24\n  main: index.js\n");
    track(
      ".github/workflows/bad-json.yml",
      "on: push\njobs:\n  broken:\n    runs-on: ${{ fromJSON('[not-json]') }}\n    steps:\n      - run: echo ok\n",
    );
    assert.match(run(1), /\.github\/workflows\/bad-json\.yml: broken: invalid runs-on fromJSON/);
    track(
      ".github/workflows/bad-json.yml",
      "on: push\njobs:\n  broken:\n    runs-on: [self-hosted, Linux, home-linux-isolated]\n    steps:\n      - run: if [ a = b ]; then echo unclosed\n",
    );
    assert.match(run(1), /\.github\/workflows\/bad-json\.yml: broken step 1: shell parse error/);
  },
);

await test(
  "arch-neutral home Linux jobs select downloads and Docker platforms per step",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const file = ".github/workflows/tools.yml";
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    const mixed = `\${{ github.event.repository.private && fromJSON('["self-hosted","macOS","ARM64"]') || fromJSON('${JSON.stringify(labels)}') }}`;
    /** @param {string | string[] | Record<string, unknown>} runner @param {object[]} steps @param {Record<string, unknown>} [extra] */
    function workflow(runner, steps, extra = {}) {
      track(
        file,
        JSON.stringify({ on: "push", ...extra, jobs: { tools: { "runs-on": runner, steps } } }),
      );
    }
    const curl = "curl -fsSL https://example.org/tool-linux-amd64.tar.gz";
    const wget = "wget https://example.org/x86_64/tool";
    const docker = "docker run --platform linux/amd64 image";
    const arm = "curl -fsSL https://example.org/tool-linux-arm64.tar.gz";
    const switched = `case "$(uname -m)" in\n  x86_64) ${curl} ;;\n  aarch64) ${arm} ;;\nesac`;
    const x86Url = "https://example.org/tool-linux-amd64.tar.gz";
    const otherUrl = "https://example.org/tool";
    for (const command of [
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
    ]) {
      workflow(labels, [{ run: switched }, { run: command }]);
      assert.match(run(1), /tools\.yml: tools step 2:.*home-linux-isolated/);
    }
    // Object runs-on { group, labels } and workflow/job/step env precedence.
    workflow({ group: "home", labels }, [{ run: 'curl "$URL"' }], {
      env: { URL: "https://example.org/tool-amd64" },
    });
    assert.match(run(1), /tools\.yml: tools step 1:.*home-linux-isolated/);
    workflow({ group: "home", labels }, [{ env: { URL: otherUrl }, run: 'curl "$URL"' }], {
      env: { URL: x86Url },
    });
    run(0);

    workflow(labels, [{ env: { ARCH: "${{ runner.arch }}" }, run: curl }]);
    assert.match(run(1), /tools\.yml: tools step 1:.*home-linux-isolated/);
    workflow(labels, [{ env: { URL: "https://example.org/tool-amd64" }, run: 'wget "$URL"' }]);
    assert.match(run(1), /tools\.yml: tools step 1:.*home-linux-isolated/);
    workflow(mixed, [{ run: curl }]);
    assert.match(run(1), /tools\.yml: tools step 1:.*home-linux-isolated/);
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
    run(0);
    for (const runner of [[...labels, "X64"], [...labels, "ARM64"], "ubuntu-latest"]) {
      workflow(runner, [{ run: curl }, { run: docker }]);
      run(0);
    }
  },
);

await test(
  "home runner analyzer handles wrappers, URL interpolation/query/x64, inversions, guards, composite actions, functions, case terminators/globs, scoping, and expansion",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const file = ".github/workflows/advanced.yml";
    const labels = ["self-hosted", "Linux", "home-linux-isolated"];
    /** @param {object[]} steps */
    const workflow = (steps) => {
      track(file, JSON.stringify({ on: "push", jobs: { adv: { "runs-on": labels, steps } } }));
    };
    const curl = "curl -fsSL https://example.org/tool-linux-amd64.tar.gz";
    const arm = "curl -fsSL https://example.org/tool-linux-arm64.tar.gz";
    const docker = "docker run --platform linux/amd64 image";

    // Failing cases across IMP-062..IMP-074.
    const failingSteps = [
      // IMP-062: execution wrappers.
      { run: `sudo -u root -- ${docker}` },
      { run: `sudo -E ${curl}` },
      { run: `command -p ${curl}` },
      { run: `command -- ${curl}` },
      { run: `env -u FOO BAR=1 ${curl}` },
      { run: `env URL=https://example.org/tool-amd64 bash -ec 'curl "$URL"'` },
      { run: `sudo -u root env -u X command -- sh -euo pipefail -c '${docker}'` },
      // IMP-063: multi-valued URL interpolation, query/fragment, x86-64/x64.
      {
        run: 'if [ -f flag ]; then arch=amd64; else arch=arm64; fi\ncurl "https://example.org/tool-${arch}.tar.gz"',
      },
      { run: 'curl "https://example.org/download?os=linux&arch=x64"' },
      { run: 'curl "https://example.org/release#linux-x86-64"' },
      { run: "wget https://example.org/tool-x86-64.bin" },
      { run: "curl https://example.org/tool-linux-x64.tar.gz" },
      // IMP-064: != and ! inversion + unsafe disjunctive/negated step guards.
      { run: `if [ "$(uname -m)" != x86_64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if ! [ "$(uname -m)" = x86_64 ]; then ${curl}; else ${arm}; fi` },
      { if: "runner.arch == 'X64' || github.event_name == 'push'", run: docker },
      { if: "!(runner.arch == 'X64')", run: docker },
      // IMP-066: Bash function calls (reachable, $1 arg, and unresolved fallback).
      { run: `dl() { ${curl}; }\ndl` },
      { run: 'dl() { curl -fsSL "$1"; }\ndl https://example.org/tool-amd64.tar.gz' },
      { run: `dl() { ${curl}; }\n"$DYNAMIC_FN"` },
      // IMP-067: case ;& fallthrough and ;;& continue-matching.
      { run: `case "$(uname -m)" in aarch64) echo arm ;& x86_64) ${curl} ;; esac` },
      { run: `case "$(uname -m)" in a*) echo a ;;& aarch64) ${curl} ;; x86_64) echo x ;; esac` },
      // IMP-068: quoted glob stays literal ("a*" and 'a*' do NOT match aarch64).
      { run: `case "$(uname -m)" in "a*") ${arm} ;; *) ${curl} ;; esac` },
      { run: `case "$(uname -m)" in 'a*') ${arm} ;; *) ${curl} ;; esac` },
      // IMP-069: += append assignment (single & multi-valued).
      { run: 'url="https://example.org/tool-"\nurl+="linux-amd64.tar.gz"\ncurl "$url"' },
      {
        run: 'url="https://example.org/tool-"\nif [ -f f ]; then a=amd64; else a=arm64; fi\nurl+="$a"\ncurl "$url"',
      },
      // IMP-070: scoped prefix assignment visible to bash -c and called function.
      { run: `URL=https://example.org/tool-amd64 bash -c 'curl "$URL"'` },
      { run: `dl() { curl "$URL"; }\nURL=https://example.org/tool-amd64 dl` },
      // IMP-072: brace-delimited env/runner.arch adjacent to identifier characters.
      {
        env: { ARCH: "amd64" },
        run: 'curl "https://example.org/tool_${{ env.ARCH }}_linux.tar.gz"',
      },
      // IMP-073: ${VAR:-default} and transitive variable chaining.
      { run: 'curl "https://example.org/tool-${MISSING_ARCH:-amd64}.tar.gz"' },
      { run: `a='$b'\nb=amd64\ncurl "https://example.org/tool-$a.tar.gz"` },
      // IMP-074: curl --expand-url=<url>.
      { run: "curl --expand-url=https://example.org/tool-amd64.tar.gz" },
    ];
    for (const step of failingSteps) {
      workflow([step]);
      assert.match(run(1), /advanced\.yml: adv step 1:.*home-linux-isolated/, JSON.stringify(step));
    }

    // IMP-065: local composite action invoked by neutral runner.
    track(
      ".github/actions/fetch/action.yml",
      `name: Fetch tool\ndescription: Test fixture\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: ${curl}\n`,
    );
    workflow([{ uses: "./.github/actions/fetch" }]);
    assert.match(
      run(1),
      /advanced\.yml: adv step 1 -> \.github\/actions\/fetch\/action\.yml step 1:.*home-linux-isolated/,
    );
    // Guarded composite action call passes.
    workflow([{ if: "success() && runner.arch == 'X64'", uses: "./.github/actions/fetch" }]);
    run(0);
    // Arch-switched composite action passes.
    track(
      ".github/actions/fetch/action.yml",
      `name: Fetch tool\ndescription: Test fixture\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        if [ "$(uname -m)" != aarch64 ]; then ${curl}; else ${arm}; fi\n`,
    );

    // Passing cases across IMP-062..IMP-074.
    workflow([
      { uses: "./.github/actions/fetch" },
      // IMP-062: command -v/-V does not execute; env -i clears outer URL.
      { run: "command -v docker\ncommand -V curl\ncommand -pv docker" },
      { env: { URL: "https://example.org/tool-amd64" }, run: `env -i bash -c 'curl "$URL"'` },
      // IMP-063: separator boundaries prevent false positives on box64/x640.
      { run: "curl https://example.org/box64/tool\ncurl https://example.org/x640/tool" },
      // IMP-064: !=, ! inversion, and safe conjunctive step guards.
      { run: `if [ "$(uname -m)" != aarch64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if ! [ "$(uname -m)" = aarch64 ]; then ${curl}; else ${arm}; fi` },
      { run: `if [[ ! "$(uname -m)" == aarch64 ]]; then ${curl}; else ${arm}; fi` },
      { if: "success() && runner.arch == 'X64'", run: docker },
      {
        if: "${{ (github.event_name == 'push' || github.event_name == 'pull_request') && runner.arch == 'X64' }}",
        run: docker,
      },
      // IMP-066: function only called in x86_64 branch is not reachable on ARM64.
      {
        run: `install_x86() { ${curl}; }\ninstall_arm() { ${arm}; }\ncase "$(uname -m)" in\n  x86_64) install_x86 ;;\n  aarch64) install_arm ;;\nesac`,
      },
      // IMP-067: ;;& where subsequent clause does not match aarch64.
      { run: `case "$(uname -m)" in a*) echo a ;;& x86_64) ${curl} ;; esac` },
      // IMP-068: partial-quoted glob "aarch"* matches aarch64.
      { run: `case "$(uname -m)" in "aarch"*) ${arm} ;; *) ${curl} ;; esac` },
      // IMP-070: per-command prefix assignment does not leak into enclosing scope.
      {
        run: 'url=https://example.org/ok\nurl=https://example.org/tool-amd64 echo hi\ncurl "$url"',
      },
      // IMP-071: subshell, command substitution, and pipeline stage mutations stay isolated.
      {
        env: { URL: "https://example.org/ok" },
        run: '(URL=https://example.org/tool-amd64; echo "$URL")\ncurl "${{ env.URL }}"',
      },
      {
        env: { URL: "https://example.org/ok" },
        run: 'x=$(URL=https://example.org/tool-amd64; echo "$URL")\necho "$x"\ncurl "${{ env.URL }}"',
      },
      {
        env: { URL: "https://example.org/ok" },
        run: 'echo ok | { URL=https://example.org/tool-amd64; echo "$URL"; }\ncurl "${{ env.URL }}"',
      },
      // IMP-072: brace-delimited runner.arch works in condition.
      { run: `if [ "\${{ runner.arch }}" = ARM64 ]; then ${arm}; else ${curl}; fi` },
      // IMP-073: $$ stays literal and does not expand $VAR.
      { run: 'VAR=amd64\necho "$VAR"\ncurl "https://example.org/$$VAR"' },
      // IMP-074: Docker flag scan stops at --.
      { run: "docker run my-image -- --platform linux/amd64" },
    ]);
    run(0);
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
    track(version, workflow);
    run(0);
    track(version, workflow.replace("queue: max", "queue: typo"));
    assert.match(run(1), /unexpected key "queue" for "concurrency" section/);
    track(version, workflow.replace("cancel-in-progress: false", "cancel-in-progress: true"));
    assert.match(run(1), /unexpected key "queue" for "concurrency" section/);
    track(
      version,
      workflow.replace(
        "    steps:",
        "    concurrency:\n      group: job\n      queue: typo\n    steps:",
      ),
    );
    assert.match(run(1), /unexpected key "queue" for "concurrency" section/);
    track(version, workflow);
    const canary = ".github/workflows/pi-canary.yml";
    const canaryWorkflow =
      "on: workflow_dispatch\nconcurrency:\n  group: pi-release-canary\n  cancel-in-progress: false\n  queue: max\n" +
      "jobs:\n  qualify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    track(canary, canaryWorkflow);
    run(0);
    track(canary, canaryWorkflow.replace("queue: max", "queue: typo"));
    assert.match(run(1), /unexpected key "queue" for "concurrency" section/);
    track(canary, canaryWorkflow.replace("cancel-in-progress: false", "cancel-in-progress: true"));
    assert.match(run(1), /unexpected key "queue" for "concurrency" section/);
    track(canary, canaryWorkflow);
    track(".github/workflows/ci.yaml", workflow);
    assert.match(run(1), /ci\.yaml:.*unexpected key "queue"/);
  },
);

await test(
  "baseline checks nested Cargo workspaces once, reports fmt+clippy concurrently with finite timeout, and runs both Ruff checks",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    track("native/Cargo.toml", '[workspace]\nmembers = ["lib"]\nresolver = "2"\n');
    const manifest = '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n';
    track("native/lib/Cargo.toml", manifest);
    // Unformatted AND unused variable: both cargo fmt and cargo clippy diagnostics appear in one pass.
    track("native/lib/src/lib.rs", "pub fn example() { let unused = 1; }\n");
    execFileSync("cargo", ["generate-lockfile", "--offline"], {
      cwd: join(cwd, "native"),
      env: hermeticEnv(),
    });
    execFileSync("git", ["add", "native/Cargo.lock"], { cwd });
    const both = run(1);
    assert.match(both, /cargo fmt/);
    assert.match(both, /unused variable/);

    track("native/lib/src/lib.rs", "pub fn example() {}\n");
    track("native/lib/Cargo.toml", `${manifest}[lints.cargo]\nnonexistent_lint = "deny"\n`);
    assert.match(run(1), /warnings are denied by `build.warnings`/);
    track("native/lib/Cargo.toml", manifest);
    track("tools/example.py", "import sys\n");
    assert.match(run(1), /F401/);
    track("tools/example.py", "value=1\n");
    assert.match(run(1), /would be reformatted/i);
    track("tools/example.py", "value = 1\n");
    assert.equal(run(0).match(/\$ cargo clippy /g)?.length, 1);

    // Verify finite timeout (1_800_000) instead of timeout: 0 on cargo clippy.
    const source = readFileSync(script, "utf8");
    assert.match(source, /RUST_CLIPPY_TIMEOUT_MS = 1_800_000/);
    assert.doesNotMatch(source, /timeout:\s*0\b/);
  },
);

await test(
  "baseline drains piped output over a pipe buffer before exiting on a failed check",
  options,
  async (t) => {
    const { cwd, track } = checkout(t);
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
    const result = await spawnCapture(process.execPath, [script], {
      cwd,
      env: hermeticEnv({ RUFF: fakeRuff }),
    });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(`${"o".repeat(300000)}\nRUFF-STDOUT-TAIL\n`));
    assert.ok(result.stderr.includes(`${"e".repeat(300000)}\nRUFF-STDERR-TAIL\n`));
    assert.ok(result.stderr.indexOf("RUFF-STDERR-TAIL") < result.stderr.indexOf("ruff exited 1"));
  },
);

await test(
  "home runner analyzer handles repeated composite actions, eval, env -S, bash options, prefix/local/positional scoping, and unset",
  options,
  (t) => {
    const { track, run } = checkout(t);
    track("AGENTS.md", link);
    track(".github/actionlint.yaml", "self-hosted-runner:\n  labels: [home-linux-isolated]\n");
    const labels = "[self-hosted, Linux, home-linux-isolated]";
    const arm = "curl -fsSL https://example.org/tool-linux-arm64.tar.gz";
    const x86 = "curl -fsSL https://example.org/tool-linux-amd64.tar.gz";

    /** @param {readonly Record<string, unknown>[]} steps */
    function writeWorkflow(steps) {
      const yaml = steps
        .map((step) => {
          const lines = [];
          if (typeof step.uses === "string") {
            lines.push(`      - uses: ${step.uses}`);
          }
          if (typeof step.run === "string") {
            lines.push(
              `      - run: |\n${step.run
                .split("\n")
                .map((line) => `          ${line}`)
                .join("\n")}`,
            );
          }
          if (typeof step.env === "object" && step.env !== null) {
            lines.push("        env:");
            for (const [k, v] of Object.entries(step.env)) {
              lines.push(`          ${k}: ${JSON.stringify(v)}`);
            }
          }
          return lines.join("\n");
        })
        .join("\n");
      track(
        ".github/workflows/review.yml",
        `on: push\njobs:\n  build:\n    runs-on: ${labels}\n    steps:\n${yaml}\n`,
      );
    }

    // Fix #3: calling the same local composite action twice with different env inspects BOTH calls.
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

    // Unsafe patterns that MUST fail:
    const unsafeSteps = [
      // Fix #4: eval direct, expanded, and eval variable mutation propagating to enclosing scope.
      { run: `eval "${x86}"` },
      { run: 'u="https://example.org/tool-amd64.tar.gz"\neval curl \'"$u"\'' },
      { run: "eval 'url=https://example.org/tool-amd64.tar.gz'\ncurl -fsSL \"$url\"" },
      // Fix #5: env -S / --split-string.
      {
        run: "env -S 'ARCH=amd64 sh -c \"curl -fsSL https://example.org/tool-$ARCH.tar.gz\"'",
      },
      { run: `env --split-string='${x86}'` },
      // Fix #6: bash -O/+O/--rcfile/--init-file before -c.
      { run: `bash -O extglob -c '${x86}'` },
      { run: `bash +O extglob -c '${x86}'` },
      { run: `bash --rcfile /dev/null -c '${x86}'` },
      { run: `bash --init-file /dev/null -c '${x86}'` },
      // Fix #7: sequential prefix assignments expand through the prefix target map.
      { run: 'A=amd64 B="https://example.org/tool-$A.tar.gz" sh -c \'curl -fsSL "$B"\'' },
      // Fix #9: non-prefixed global mutation inside prefixed function call persists after return.
      {
        run: 'set_url() { url="https://example.org/tool-${ARCH}.tar.gz"; }\nARCH=amd64 set_url\ncurl -fsSL "$url"',
      },
      // Fix #10: local inside function does not overwrite caller's amd64 variable; declare -g DOES leak globally.
      {
        run: 'f() { local url=https://example.org/tool-arm64.tar.gz; }\nurl=https://example.org/tool-amd64.tar.gz\nf\ncurl -fsSL "$url"',
      },
      {
        run: 'f() { declare -g url=https://example.org/tool-amd64.tar.gz; }\nurl=https://example.org/tool-arm64.tar.gz\nf\ncurl -fsSL "$url"',
      },
      // Fix #11: export / readonly persist prefix assignments in enclosing scope.
      { run: 'ARCH=amd64 export FOO=1\ncurl -fsSL "https://example.org/tool-${ARCH}.tar.gz"' },
      { run: 'ARCH=amd64 readonly BAR=1\ncurl -fsSL "https://example.org/tool-${ARCH}.tar.gz"' }, // P1: compound shell tests, glob patterns, and unresolved RHS expansions must NOT prune ARM branches.
      { run: `if [[ "$RUNNER_ARCH" == ARM64 && -n "$TOKEN" ]]; then ${x86}; else :; fi` },
      { run: `if [ "$RUNNER_ARCH" = "ARM64" -a -n "$TOKEN" ]; then ${x86}; else :; fi` },
      { run: `if [[ "$RUNNER_ARCH" == *ARM* ]]; then ${x86}; else :; fi` },
      { run: `if [[ "$RUNNER_ARCH" == "$WANTED" ]]; then ${x86}; else :; fi` },
      // P2: function mutations (unset -f) in subshells/command substitutions/pipelines stay isolated.
      { run: `fetch() { ${x86}; }\n(unset -f fetch)\nfetch` },
      { run: `fetch() { ${x86}; }\nx=$(unset -f fetch)\necho "$x"\nfetch` },
      { run: `fetch() { ${x86}; }\necho ok | { unset -f fetch; }\nfetch` }, // P2 (PRRT_kwDOUjIs7s7KVo1F): conditional branch joins preserve possible function bindings.
      {
        run: `if [[ -n "$TOKEN" ]]; then fetch() { ${x86}; }; else fetch() { :; }; fi\nfetch`,
      },
      {
        run: `fetch() { ${x86}; }\nif [[ -n "$TOKEN" ]]; then unset -f fetch; fi\nfetch`,
      },
      {
        run: `case "$MODE" in a) fetch() { ${x86}; } ;; b) fetch() { :; } ;; esac\nfetch`,
      }, // P2 (PRRT_kwDOUjIs7s7KVwTw): conditionally defined or unset functions retain the unbound path.
      {
        run: 'arch=amd64\nif [[ -n "$TOKEN" ]]; then setup() { arch=arm64; }; fi\nsetup || :\ncurl -fsSL "https://example.org/tool-$arch"',
      },
      {
        run: 'arch=amd64\nsetup() { arch=arm64; }\nif [[ -n "$TOKEN" ]]; then unset -f setup; fi\nsetup || :\ncurl -fsSL "https://example.org/tool-$arch"',
      }, // P2 (PRRT_kwDOUjIs7s7KV5EY): expanded command names join from the same incoming state.
      {
        run: 'bad() { arch=amd64; }\ngood() { arch=arm64; }\nif [[ -n "$TOKEN" ]]; then fn=bad; else fn=good; fi\n"$fn"\ncurl -fsSL "https://example.org/tool-$arch"',
      },
      {
        run: 'arch=amd64\ngood() { arch=arm64; }\nif [[ -n "$TOKEN" ]]; then fn=good; else fn=:; fi\n"$fn"\ncurl -fsSL "https://example.org/tool-$arch"',
      },
    ];
    for (const step of unsafeSteps) {
      writeWorkflow([step]);
      assert.match(run(1), /review\.yml: build step 1:.*home-linux-isolated/, JSON.stringify(step));
    }

    // Safe patterns that MUST pass:
    writeWorkflow([
      // Fix #3: repeated composite action calls both safe.
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "arm64" } },
      { uses: "./.github/actions/fetch-arch", env: { ARCH: "aarch64" } },
      // Fix #4: safe eval.
      { run: `eval "${arm}"` },
      // Fix #5: safe env -S.
      { run: `env -S '${arm}'` },
      // Fix #8: outer $2 does NOT leak into inner function called with only 1 arg.
      {
        run: [
          'inner() { curl -fsSL "https://example.org/tool-${2:-arm64}.tar.gz"; }',
          "outer() { inner arm64; }",
          "outer a amd64",
        ].join("\n"),
      },
      // Fix #9: prefix assignment on function call restores caller binding after return.
      {
        run: [
          'log_arch() { echo "$ARCH"; }',
          "ARCH=arm64",
          "ARCH=amd64 log_arch",
          'curl -fsSL "https://example.org/tool-${ARCH}.tar.gz"',
        ].join("\n"),
      },
      // Fix #10: declare/typeset inside function stays local and does not leak amd64 to caller.
      {
        run: [
          'f() { declare url=https://example.org/tool-amd64.tar.gz; echo "$url"; }',
          "url=https://example.org/tool-arm64.tar.gz",
          "f",
          'curl -fsSL "$url"',
        ].join("\n"),
      },
      {
        run: [
          'f() { typeset url=https://example.org/tool-amd64.tar.gz; echo "$url"; }',
          "url=https://example.org/tool-arm64.tar.gz",
          "f",
          'curl -fsSL "$url"',
        ].join("\n"),
      },
      // Fix #12: unset, unset -v, and unset -f remove prior bindings/functions.
      {
        run: 'url=https://example.org/tool-amd64.tar.gz\nunset url\ncurl -fsSL "${url:-https://example.org/tool-arm64.tar.gz}"',
      },
      {
        run: 'url=https://example.org/tool-amd64.tar.gz\nunset -v url\ncurl -fsSL "${url:-https://example.org/tool-arm64.tar.gz}"',
      },
      {
        run: `dl() { ${x86}; }\nif [ "$(uname -m)" = x86_64 ]; then dl; else echo arm; fi\nunset -f dl\ndl`,
      },
      // P2: function definitions inside a subshell do not leak to the outer shell.
      {
        run: [
          `fetch() { ${arm}; }`,
          `(fetch() { ${x86}; }; if [ "$(uname -m)" = x86_64 ]; then fetch; else echo sub; fi)`,
          "fetch",
        ].join("\n"),
      }, // P2 (PRRT_kwDOUjIs7s7KVo1F): function unset on ALL conditional branches is killed.
      {
        run: [
          `fetch() { ${x86}; }`,
          'if [ "$(uname -m)" = x86_64 ]; then fetch; else echo arm; fi',
          'if [[ -n "$TOKEN" ]]; then unset -f fetch; else unset -f fetch; fi',
          "fetch",
        ].join("\n"),
      },
      // P2 (PRRT_kwDOUjIs7s7KVwTw): function definitely defined on every branch has no unbound path.
      {
        run: [
          "arch=amd64",
          'if [[ -n "$TOKEN" ]]; then setup() { arch=arm64; }; else setup() { arch=aarch64; }; fi',
          "setup",
          'curl -fsSL "https://example.org/tool-$arch"',
        ].join("\n"),
      },
      // P2 (PRRT_kwDOUjIs7s7KV5EY): all expanded command-name candidates stay ARM-safe.
      {
        run: [
          "f1() { arch=arm64; }",
          "f2() { arch=aarch64; }",
          'if [[ -n "$TOKEN" ]]; then fn=f1; else fn=f2; fi',
          '"$fn"',
          'curl -fsSL "https://example.org/tool-$arch"',
        ].join("\n"),
      },
    ]);
    run(0);
  },
);
