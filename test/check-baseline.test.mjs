import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  /** @param {number} expected @param {NodeJS.ProcessEnv} [env] */
  function run(expected, env = {}) {
    const result = spawnSync(process.execPath, [script], {
      cwd,
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, expected, log);
    return log;
  }
  return { cwd, track, run };
}

await test(
  "baseline requires the canonical link in a tracked root instruction file",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    writeFileSync(join(cwd, "AGENTS.md"), link);
    track("nested/AGENTS.md", link);
    track("AGENTS.override.md", `${link}.old`);
    assert.match(run(1), /AGENTS/);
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
    assert.match(run(1), /tsconfig/);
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
    assert.match(run(1), /ban-ts-comment/);
    track("module.mjs", "export const value = 1;\n");
    track(
      "index.ts",
      '// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\nexport const value: number = "bad";\n',
    );
    assert.match(run(1), /index\.ts:2: repo-policy\/ban-ts-comment/);
    track("index.ts", "// @TS-IGNORE\nexport const value: number = 1;\n");
    assert.match(run(1), /ban-ts-comment/);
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
    assert.match(run(1), /ban-ts-comment/);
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
    assert.match(run(1), /ban-ts-comment/);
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
  "baseline installs root and nested npm and pnpm locks without scanning node_modules",
  options,
  async (t) => {
    const { cwd, track } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(
      parse(readFileSync(new URL("../.github/workflows/baseline.yml", import.meta.url), "utf8")),
    );
    const steps = records(readRecord(readRecord(workflow.jobs).baseline).steps);
    const command = string(
      steps.find((step) => step.name === "Install caller dependencies for type checking")?.run,
    );
    track("dep/package.json", '{"name":"dep","version":"1.0.0"}');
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
    });
    execFileSync("git", ["add", `${pnpm}/pnpm-lock.yaml`], { cwd });
    track("vendor/node_modules/example/package-lock.json", "not a project");
    track("vendor/node_modules/example/pnpm-lock.yaml", "not a project");
    execFileSync("bash", ["-eo", "pipefail", "-c", command], {
      cwd,
      env: { ...process.env, npm_config_offline: "true" },
    });
    for (const directory of [".", "nested project", pnpm]) {
      assert.ok(existsSync(join(cwd, directory, "node_modules/dep/package.json")), directory);
    }
  },
);

await test(
  "every home runner job and required check name uses the same admission",
  options,
  async () => {
    const { parse } = await import("yaml");
    /** @param {string} name */
    function jobs(name) {
      const file = new URL(`../.github/workflows/${name}.yml`, import.meta.url);
      return readRecord(readRecord(parse(readFileSync(file, "utf8"))).jobs);
    }
    /** @param {unknown} expression */
    const normalize = (expression) => string(expression).replaceAll(/\s+/g, " ");
    const baseline = readRecord(jobs("baseline").baseline);
    const admission = normalize(baseline.if).slice(3, -2).trim();
    assert.ok(
      admission.startsWith(
        "toJSON(github.event.repository.private) == 'false' || ( github.event.repository.private == true &&",
      ),
    );
    const compatibility = jobs("pi-compatibility");
    for (const [id, job] of Object.entries(compatibility)) {
      assert.ok(normalize(readRecord(job).if).includes(admission), id);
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
  "baseline Node resolver parses version files and BOM package manifests",
  options,
  async (t) => {
    const { cwd } = checkout(t);
    const { parse } = await import("yaml");
    const workflow = readRecord(
      parse(readFileSync(new URL("../.github/workflows/baseline.yml", import.meta.url), "utf8")),
    );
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
    assert.match(
      string(steps.find((step) => step.name === "Check tracked sources")?.run),
      /steps\.automation_node\.outputs\.node/,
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
        env: {
          ...process.env,
          AUTOMATION_NODE: process.execPath,
          GITHUB_OUTPUT: output,
          REQUESTED_NODE_VERSION: requested,
          ...env,
        },
        encoding: "utf8",
      });
    };
    /** @param {string} path @param {string} [requested] */
    const resolve = (path, requested = "") => {
      const result = execute(path, requested);
      assert.equal(result.status, 0, result.stderr);
      return readFileSync(join(path, "github-output"), "utf8");
    };
    const nvmrc = directory("nvmrc");
    writeFileSync(join(nvmrc, ".nvmrc"), "lts/*\n# alias\n");
    assert.equal(resolve(nvmrc), "version=lts/*\n");
    const commented = directory("commented");
    writeFileSync(join(commented, ".nvmrc"), "24 # LTS\n");
    assert.equal(resolve(commented), "version=24\n");
    const nodeVersion = directory("node-version");
    writeFileSync(join(nodeVersion, ".node-version"), "node\n");
    assert.equal(resolve(nodeVersion), "version=node\n");
    const bom = directory("bom");
    writeFileSync(
      join(bom, "package.json"),
      `\uFEFF${JSON.stringify({ engines: { node: "22" } })}`,
    );
    assert.equal(resolve(bom), "version=22\n");
    const whitespace = directory("whitespace");
    writeFileSync(
      join(whitespace, "package.json"),
      JSON.stringify({ volta: { node: "   " }, engines: { node: "20" } }),
    );
    assert.equal(resolve(whitespace), "version=20\n");
    const runtimeWhitespace = directory("runtime-whitespace");
    writeFileSync(
      join(runtimeWhitespace, "package.json"),
      JSON.stringify({
        devEngines: { runtime: [{ name: "node", version: "   " }] },
        engines: { node: "24" },
      }),
    );
    assert.equal(resolve(runtimeWhitespace), "version=24\n");
    const runtimeObject = directory("runtime-object");
    writeFileSync(
      join(runtimeObject, "package.json"),
      JSON.stringify({
        devEngines: { runtime: { name: "node", version: " 22 " } },
        engines: { node: "24" },
      }),
    );
    assert.equal(resolve(runtimeObject), "version=22\n");
    const runtimeObjectWhitespace = directory("runtime-object-whitespace");
    writeFileSync(
      join(runtimeObjectWhitespace, "package.json"),
      JSON.stringify({
        devEngines: { runtime: { name: "node", version: "   " } },
        engines: { node: "20" },
      }),
    );
    assert.equal(resolve(runtimeObjectWhitespace), "version=20\n");
    const declaredAbsent = directory("declared-absent");
    writeFileSync(join(declaredAbsent, "package.json"), JSON.stringify({ name: "fixture" }));
    assert.equal(resolve(declaredAbsent), "version=26\n");
    const invalid = directory("invalid");
    writeFileSync(join(invalid, "package.json"), '{"engines":');
    const invalidResult = execute(invalid);
    assert.notEqual(invalidResult.status, 0);
    assert.match(invalidResult.stderr, /Invalid package\.json/);
    assert.equal(readFileSync(join(invalid, "github-output"), "utf8"), "");
    const explicit = directory("explicit");
    assert.equal(resolve(explicit, "lts/*"), "version=lts/*\n");
  },
);

await test(
  "baseline checks shell outside scripts, composite Bash and workflow steps with the selected tools",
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
    const action = "runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n";
    track(".github/actions/nested/action.yaml", `${action}        echo $1\n`);
    assert.match(run(1), /SC2086/);
    track(".github/actions/nested/action.yaml", `${action}        echo "$1"\n`);
    const workflow = "on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n";
    track(".github/workflows/ci.yml", `${workflow}      - run: echo $1\n`);
    assert.match(run(1), /SC2086/);
    track(".github/workflows/ci.yml", `${workflow}      - run: echo "$1"\n`);
    run(0);
    assert.match(run(1, { SHELLCHECK: "/missing/shellcheck" }), /ENOENT/);
    assert.match(run(1, { ACTIONLINT: "/missing/actionlint" }), /ENOENT/);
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
    /** @param {string | string[]} runner @param {object[]} steps */
    function workflow(runner, steps) {
      track(file, JSON.stringify({ on: "push", jobs: { tools: { "runs-on": runner, steps } } }));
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
    assert.match(run(1), /queue/);
    track(version, workflow.replace("cancel-in-progress: false", "cancel-in-progress: true"));
    assert.match(run(1), /queue/);
    track(
      version,
      workflow.replace(
        "    steps:",
        "    concurrency:\n      group: job\n      queue: typo\n    steps:",
      ),
    );
    assert.match(run(1), /queue/);
    track(version, workflow);
    const canary = ".github/workflows/pi-canary.yml";
    const canaryWorkflow =
      "on: workflow_dispatch\nconcurrency:\n  group: pi-release-canary\n  cancel-in-progress: false\n" +
      "jobs:\n  qualify:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n" +
      "  report:\n    needs: qualify\n    concurrency:\n      group: pi-release-canary-report\n      cancel-in-progress: false\n      queue: max\n" +
      "    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";
    track(canary, canaryWorkflow);
    run(0);
    track(canary, canaryWorkflow.replace("queue: max", "queue: typo"));
    assert.match(run(1), /queue/);
    track(
      canary,
      canaryWorkflow.replace(
        "  report:\n    needs: qualify\n    concurrency:\n      group: pi-release-canary-report\n      cancel-in-progress: false",
        "  report:\n    needs: qualify\n    concurrency:\n      group: pi-release-canary-report\n      cancel-in-progress: true",
      ),
    );
    assert.match(run(1), /queue/);
    track(canary, canaryWorkflow);
    track(".github/workflows/ci.yaml", workflow);
    assert.match(run(1), /ci\.yaml:.*unexpected key "queue"/);
  },
);

await test(
  "baseline checks nested Cargo workspaces once and runs both Ruff checks",
  options,
  (t) => {
    const { cwd, track, run } = checkout(t);
    track("AGENTS.md", link);
    track("native/Cargo.toml", '[workspace]\nmembers = ["lib"]\nresolver = "2"\n');
    const manifest = '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n';
    track("native/lib/Cargo.toml", manifest);
    track("native/lib/src/lib.rs", "pub fn example() { let unused = 1; }\n");
    execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: join(cwd, "native") });
    execFileSync("git", ["add", "native/Cargo.lock"], { cwd });
    assert.match(run(1), /cargo fmt/);
    track("native/lib/src/lib.rs", "pub fn example() {\n    let unused = 1;\n}\n");
    assert.match(run(1), /unused variable/);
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
      env: { ...process.env, RUFF: fakeRuff },
    });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes(`${"o".repeat(300000)}\nRUFF-STDOUT-TAIL\n`));
    assert.ok(result.stderr.includes(`${"e".repeat(300000)}\nRUFF-STDERR-TAIL\n`));
    assert.ok(result.stderr.indexOf("RUFF-STDERR-TAIL") < result.stderr.indexOf("ruff exited 1"));
  },
);
