import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { spawnCapture } from "../scripts/process.mjs";
import { readRecord } from "../scripts/validation.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const qualityScript = join(repoRoot, "scripts/check-quality.mjs");
const hasToolchain =
  existsSync(join(repoRoot, "node_modules/jsonc-parser/package.json")) &&
  existsSync(join(repoRoot, "node_modules/oxc-parser/package.json")) &&
  existsSync(join(repoRoot, "node_modules/@oxlint/plugins/package.json")) &&
  existsSync(join(repoRoot, "node_modules/oxlint/bin/oxlint")) &&
  existsSync(join(repoRoot, "node_modules/oxfmt/bin/oxfmt")) &&
  existsSync(join(repoRoot, "node_modules/typescript/bin/tsc"));

await test(
  "raw tsconfig accepts JSONC and rejects JavaScript syntax",
  { skip: !hasToolchain },
  async (t) => {
    const { readRawTsconfig } = await import("../scripts/check-quality.mjs");
    const fixture = mkdtempSync(join(tmpdir(), "raw-tsconfig-"));
    t.after(() => rmSync(fixture, { recursive: true, force: true }));
    const file = join(fixture, "tsconfig.json");
    writeFileSync(
      file,
      [
        "\uFEFF// TypeScript configuration",
        "{ /* block comment */",
        String.raw`  "extends": ["https://example.org/tsconfig.json", "a/*b*/c\"d",],`,
        '  "__proto__": {"own": true},',
        '  "values": [-12.5, false, null,],',
        "} // EOF comment",
      ].join("\n"),
    );
    const rawConfig = readRawTsconfig(file);
    assert.ok(rawConfig !== undefined);
    assert.equal(Object.getPrototypeOf(rawConfig), null);
    assert.equal(Object.hasOwn(rawConfig, "__proto__"), true);
    const proto = readRecord(rawConfig["__proto__"]);
    assert.equal(Object.getPrototypeOf(proto), null);
    assert.equal(proto["own"], true);
    assert.deepEqual(rawConfig["extends"], ["https://example.org/tsconfig.json", 'a/*b*/c"d']);
    assert.deepEqual(rawConfig["values"], [-12.5, false, null]);
    writeFileSync(file, '{"positive":1e999,"negative":-1e999}');
    assert.equal(readRawTsconfig(file)?.["positive"], Infinity);
    assert.equal(readRawTsconfig(file)?.["negative"], -Infinity);
    for (const raw of [
      "",
      "[]",
      '<!-- comment\n{"a":1}',
      '({"a":1})',
      '{ "a": }',
      "{ a: 1 }",
      '{ "a": foo() }',
      "{ a }",
      '{ ["a"]: 1 }',
      '{ get "a"() {} }',
      '{ "a"() {} }',
      "{ ...{} }",
      '{ "a": [,] }',
      '{ "a": [...[]] }',
      '{ "a": (1, 2) }',
      '{ "a": `template` }',
      '{ "a": /a/ }',
      '{ "a": 1n }',
      '{ "a": -Infinity }',
      '{ "a": - 1 }',
      '{ "a": -/*comment*/1 }',
      '{ "a": 0x10 }',
      "{ 'a': 1 }",
      '{}); sideEffect(); ({ "a": 1 }',
    ]) {
      writeFileSync(file, raw);
      assert.equal(readRawTsconfig(file), undefined, raw);
    }
  },
);

const baseCompilerOptions = {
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

/** @param {NodeJS.ProcessEnv} [overrides] @returns {NodeJS.ProcessEnv} */
function hermeticEnv(overrides = {}) {
  const env = { ...process.env };
  // Oxlint's GitHub annotation formatter omits JS plugin exception messages.
  delete env["GITHUB_ACTIONS"];
  delete env["FORCE_COLOR"];
  delete env["NO_COLOR"];
  delete env["NODE_OPTIONS"];
  return { ...env, ...overrides };
}

/** @param {import("node:test").TestContext} t */
function qualityFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-quality-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  /** @param {...string} args */
  const git = (...args) => execFileSync("git", args, { cwd: root });
  git("init", "--quiet");
  for (const entry of [
    ".gitignore",
    ".oxlintrc.json",
    ".oxfmtrc.json",
    "tsconfig.json",
    "package.json",
    "scripts/check-quality.mjs",
    "scripts/quality-compiler-sandbox.mjs",
    "scripts/observer",
    "scripts/fleet.mjs",
    "scripts/npm-registry.mjs",
    "scripts/oxlint-ts-comments.mjs",
    "scripts/process.mjs",
    "scripts/validation.mjs",
    "scripts/workspace.mjs",
  ]) {
    mkdirSync(dirname(join(root, entry)), { recursive: true });
    cpSync(join(repoRoot, entry), join(root, entry), { recursive: true });
  }
  mkdirSync(join(root, "docs"));
  git("add", ".");
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
  // Local qualification receipts and copied probes are generated inputs, not maintained code.
  mkdirSync(join(root, "evidence"));
  writeFileSync(join(root, "evidence", "qualification.json"), '{"result":"passed"}\n');
  writeFileSync(join(root, "evidence", "probe.mjs"), "console.log(unknownProbe);\n");
  const commonPath = join(root, "scripts/validation.mjs");
  const observerPath = join(root, "scripts/observer/observe.ts");
  const originalCommon = readFileSync(commonPath, "utf8");
  /** @param {string} content @param {readonly string[]} [args] */
  const runQuality = (content, args = []) => {
    writeFileSync(commonPath, content);
    return spawnSync(process.execPath, ["scripts/check-quality.mjs", ...args], {
      cwd: root,
      env: hermeticEnv(),
      encoding: "utf8",
    });
  };
  /** @param {string} path @param {Record<string, unknown>} project */
  const writeProject = (path, project) => {
    writeJson(path, project);
    execFileSync(process.execPath, [join(root, "node_modules/oxfmt/bin/oxfmt"), "--write", path], {
      cwd: root,
      env: hermeticEnv(),
    });
  };
  return { root, git, originalCommon, runQuality, observerPath, writeProject };
}

/** @param {import("node:test").TestContext} t */
function externalRepoFixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-quality-ext-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd });
  /** @param {string} file @param {string} content */
  const write = (file, content) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), content);
  };
  /** @param {string} file @param {string} content */
  const track = (file, content) => {
    write(file, content);
    execFileSync("git", ["add", "--force", "--", file], { cwd });
  };
  /** @param {readonly string[]} [args] @param {NodeJS.ProcessEnv} [envOverrides] */
  const run = (args = [], envOverrides = {}) =>
    spawnSync(process.execPath, [qualityScript, ...args], {
      cwd,
      env: hermeticEnv(envOverrides),
      encoding: "utf8",
    });
  return { cwd, write, track, run };
}

await test(
  "oxlint-ts-comments enforces 10-char boundary, line separators, suffixes, and exact offsets",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  async () => {
    const { tsCommentViolations } = await import("../scripts/oxlint-ts-comments.mjs");
    /** @param {string} file @param {string} value */
    const firstViolation = (file, value) => tsCommentViolations(file, value)[0]?.message;
    for (const suffix of [
      "a.test-d.ts",
      "a.test-d.mts",
      "a.test-d.cts",
      "a.test-d.tsx",
      "a.spec-d.ts",
      "a.spec-d.mts",
      "a.spec-d.cts",
      "a.spec-d.tsx",
    ]) {
      assert.equal(firstViolation(suffix, " @ts-expect-error 1234567890 "), undefined, suffix);
      assert.equal(
        firstViolation(suffix, " @ts-expect-error 123456789"),
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
        `${suffix} 9-char boundary`,
      );
      assert.equal(
        firstViolation(suffix, " @ts-expect-error   123456789   "),
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
        `${suffix} trimmed 9-char boundary`,
      );
      // 10 Unicode code points (each emoji is 1 code point with /u).
      assert.equal(firstViolation(suffix, " @ts-expect-error 😀😀😀😀😀😀😀😀😀😀"), undefined);
      assert.notEqual(firstViolation(suffix, " @ts-expect-error 😀😀😀😀😀😀😀😀😀"), undefined);
      assert.notEqual(firstViolation(suffix, " @ts-ignore long description here"), undefined);
      assert.notEqual(firstViolation(suffix, " @ts-nocheck long description here"), undefined);
      assert.notEqual(firstViolation(suffix, " @TS-EXPECT-ERROR long description"), undefined);
      assert.notEqual(
        firstViolation(suffix, " \uFEFF@ts-expect-error long description"),
        undefined,
      );
    }
    for (const rejectedFile of ["a.test.ts", "a.spec.ts", "a.test-d.js", "a.d.ts", "a.mjs"]) {
      assert.notEqual(
        firstViolation(rejectedFile, " @ts-expect-error valid ten plus chars"),
        undefined,
        rejectedFile,
      );
    }
    assert.equal(firstViolation("a.ts", " @ts-check"), undefined);
    // CRLF and Unicode line separators count as single line breaks for exact line/column offsets.
    const crlf = tsCommentViolations("a.ts", " line 0\r\n * @ts-ignore\r\n * line 2");
    assert.equal(crlf.length, 1);
    assert.deepEqual(crlf[0], {
      lineOffset: 1,
      columnOffset: 3,
      length: 10,
      message:
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
    });
    const ls = tsCommentViolations("a.ts", " line 0\u2028 * line 1\u2029 * @ts-nocheck");
    assert.equal(ls.length, 1);
    assert.deepEqual(ls[0], {
      lineOffset: 2,
      columnOffset: 3,
      length: 11,
      message:
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
    });
  },
);

await test(
  "quality rejects weakened compiler options in each effective project",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, originalCommon, runQuality, writeProject } = qualityFixture(t);
    const config = join(root, "tsconfig.json");
    const primary = readObject(config);
    const required = [
      "noUnusedLocals",
      "noUnusedParameters",
      "noImplicitReturns",
      "noFallthroughCasesInSwitch",
      "noImplicitOverride",
      "noUncheckedSideEffectImports",
      "forceConsistentCasingInFileNames",
      "noPropertyAccessFromIndexSignature",
      "verbatimModuleSyntax",
    ];
    for (const option of required) {
      delete readRecord(primary["compilerOptions"])[option];
    }
    delete readRecord(primary["compilerOptions"])["exactOptionalPropertyTypes"];
    delete readRecord(primary["compilerOptions"])["erasableSyntaxOnly"];
    const primaryOptions = readRecord(primary["compilerOptions"]);
    primaryOptions["lib"] = ["ES2024"];
    primaryOptions["allowUnusedLabels"] = true;
    delete primaryOptions["allowUnreachableCode"];
    writeProject(config, primary);
    const observer = join(root, "scripts/observer/tsconfig.json");
    const secondary = readObject(observer);
    secondary["compilerOptions"] = {
      ...readRecord(secondary["compilerOptions"]),
      strict: false,
      strictNullChecks: true, // Keep type-aware lint working independently of the policy check.
      noUncheckedIndexedAccess: false,
    };
    writeProject(observer, secondary);
    const result = runQuality(originalCommon);
    assert.equal(result.status, 1, result.stdout);
    assert.doesNotMatch(result.stdout, /: exit [^0]/);
    for (const option of required) {
      assert.ok(result.stdout.includes(option), result.stdout);
    }
    assert.match(
      result.stdout,
      /^\.\/tsconfig\.json: .*exactOptionalPropertyTypes.*erasableSyntaxOnly.*ESNext\.Disposable/m,
    );
    assert.match(result.stdout, /^\.\/tsconfig\.json: .*ES2025 or ESNext/m);
    assert.match(
      result.stdout,
      /^\.\/tsconfig\.json: must disable allowUnusedLabels, allowUnreachableCode/m,
    );
    assert.match(
      result.stdout,
      /^scripts\/observer\/tsconfig\.json: .*strict.*noUncheckedIndexedAccess.*exactOptionalPropertyTypes/m,
    );
  },
);

await test(
  "quality rejects all 9 explicit strict-family overrides even with strict enabled",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    const strictFamily = [
      "noImplicitAny",
      "strictNullChecks",
      "strictFunctionTypes",
      "strictBindCallApply",
      "strictBuiltinIteratorReturn",
      "strictPropertyInitialization",
      "noImplicitThis",
      "useUnknownInCatchVariables",
      "alwaysStrict",
    ];
    const disabledStrict = Object.fromEntries(strictFamily.map((option) => [option, false]));
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, ...disabledStrict },
        files: ["index.ts"],
      }),
    );
    track("index.ts", "export const value: number = 1;\n");
    const result = run(["check"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    for (const option of strictFamily) {
      assert.ok(result.stdout.includes(option), `expected ${option} in:\n${result.stdout}`);
    }
    // Also verify strict: false is reported.
    writeFileSync(
      join(cwd, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, strict: false },
        files: ["index.ts"],
      }),
    );
    const noStrict = run(["check"]);
    assert.equal(noStrict.status, 1, noStrict.stdout);
    assert.match(noStrict.stdout, /tsconfig\.json: must enable strict/);
  },
);

await test(
  "quality rejects unchecked files via noCheck, missing allowJs/checkJs, and skipLibCheck on .d.ts",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { track, run } = externalRepoFixture(t);
    track("index.ts", "export const x: number = 1;\n");
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, noCheck: true },
        files: ["index.ts"],
      }),
    );
    const noCheck = run(["check"]);
    assert.equal(noCheck.status, 1, noCheck.stdout);
    assert.match(noCheck.stdout, /tsconfig\.json skips type checking: index\.ts/);

    track("helper.mjs", "export const h = 1;\n");
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: false },
        files: ["index.ts", "helper.mjs"],
      }),
    );
    const uncheckedJs = run(["check"]);
    assert.equal(uncheckedJs.status, 1, uncheckedJs.stdout);
    assert.match(uncheckedJs.stdout, /tsconfig\.json skips type checking: helper\.mjs/);

    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: false, checkJs: true },
        files: ["index.ts", "helper.mjs"],
      }),
    );
    const disallowedJs = run(["check"]);
    assert.equal(disallowedJs.status, 1, disallowedJs.stdout);
    assert.match(disallowedJs.stdout, /tsconfig\.json skips type checking: helper\.mjs/);

    track("types.d.ts", "export declare const value: number;\n");
    track("types.d.mts", "export declare const mtsValue: number;\n");
    track("types.d.cts", "export declare const ctsValue: number;\n");
    track("style.d.css.ts", "declare const styles: MissingStyleType;\nexport default styles;\n");
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          allowJs: true,
          checkJs: true,
          skipLibCheck: true,
        },
        files: [
          "index.ts",
          "helper.mjs",
          "style.d.css.ts",
          "types.d.ts",
          "types.d.mts",
          "types.d.cts",
        ],
      }),
    );
    const skipLib = run(["check"]);
    assert.equal(skipLib.status, 1, skipLib.stdout);
    assert.match(
      skipLib.stdout,
      /tsconfig\.json skips type checking: style\.d\.css\.ts types\.d\.cts types\.d\.mts types\.d\.ts/,
    );
  },
);

await test(
  "quality follows the Git working tree, excludes fork-pack snapshots, and rejects bulk suppressions",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, git, originalCommon, runQuality } = qualityFixture(t);
    writeFileSync(
      join(root, "docs/.gitignore"),
      "scratch.json\nscratch.mjs\noxlint-suppressions.json\n",
    );
    writeFileSync(join(root, "docs/scratch.json"), '{"unformatted":true}\n');
    writeFileSync(join(root, "docs/scratch.mjs"), "export const n = missingName;\n");
    const forkPack = "test/fixtures/fork-pack/scripts";
    mkdirSync(join(root, forkPack), { recursive: true });
    const rejectedSource = "// @ts-nocheck\ndebugger;\n";
    for (const name of [
      "local-package-install.mjs",
      "npm-command.mjs",
      "package-artifacts.mjs",
      "package-workspaces.mjs",
      "release-packages.mjs",
    ]) {
      const fixture = `${forkPack}/${name}`;
      writeFileSync(join(root, fixture), rejectedSource);
      git("add", fixture);
    }
    const removed = join(root, "scripts/deleted.mjs");
    writeFileSync(removed, "throw new Error();\n");
    git("add", "scripts/deleted.mjs");
    rmSync(removed);
    const clean = runQuality(originalCommon);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    const unapproved = `${forkPack}/upstream.mjs`;
    writeFileSync(join(root, unapproved), rejectedSource);
    git("add", unapproved);
    const snapshot = runQuality(originalCommon, ["lint"]);
    assert.equal(snapshot.status, 1, snapshot.stdout + snapshot.stderr);
    assert.match(snapshot.stdout, /upstream\.mjs/);
    assert.match(snapshot.stdout, /repo-policy(?:\/|\()ban-ts-comment/);
    rmSync(join(root, unapproved));

    // Bulk oxlint suppressions must be rejected.
    const bulk = ["oxlint-suppressions.json", "docs/oxlint-suppressions.json"];
    for (const path of bulk) {
      writeFileSync(join(root, path), "{}\n");
    }
    const suppressed = runQuality(originalCommon, ["lint"]);
    assert.equal(suppressed.status, 1, suppressed.stdout + suppressed.stderr);
    assert.match(
      suppressed.stderr,
      /Remove bulk Oxlint suppressions: docs\/oxlint-suppressions\.json, oxlint-suppressions\.json/,
    );
    for (const path of bulk) {
      rmSync(join(root, path));
    }

    // Git ignores untracked evidence, but tracked inputs still belong to the gate.
    writeFileSync(join(root, "evidence/tracked.jsonc"), '// maintained\n{"unformatted":true}\n');
    git("add", "--force", "evidence/tracked.jsonc", "evidence/probe.mjs");
    mkdirSync(join(root, ".github/actions"), { recursive: true });
    writeFileSync(
      join(root, ".github/actions/new tool.mjs"),
      'import { n } from "../../docs/scratch.mjs";\nconsole.log(n);\ndebugger;\n',
    );
    mkdirSync(join(root, "tools"));
    writeFileSync(join(root, "tools/check.mjs"), "debugger;\n");
    const changed = runQuality(originalCommon);
    assert.equal(changed.status, 1, changed.stdout);
    assert.match(changed.stdout, /evidence\/tracked\.jsonc/);
    assert.match(changed.stdout, /missing project roots: evidence\/probe\.mjs/);
    assert.match(changed.stdout, /\.github\/actions\/new tool\.mjs/);
    assert.match(changed.stdout, /tools\/check\.mjs/);
    assert.match(changed.stdout, /docs\/scratch\.mjs.*Cannot find name 'missingName'/);
    assert.match(changed.stdout, /^lint: exit 1$/m);
  },
);

await test(
  "quality uses compiler config paths and ambient types in a read-only caller checkout",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, write, run } = externalRepoFixture(t);
    track(".gitignore", "node_modules/\nconfig/types/\n");
    const compilerOptions = {
      ...baseCompilerOptions,
      lib: ["esnext", "ESNext.Disposable"],
      module: "ESNext",
      erasableSyntaxOnly: false,
      types: ["fixture"],
      paths: { fixture: ["../helper.ts"] },
    };
    const base = "config/compiler.json";
    track(
      base,
      JSON.stringify({ compilerOptions: { ...compilerOptions, typeRoots: ["./types"] } }),
    );
    track(
      "tsconfig.json",
      JSON.stringify({ extends: "./config/compiler.json", files: ["index.ts", "helper.ts"] }),
    );
    track("helper.ts", "export class Helper { constructor(public value: number) {} }\n");
    track(
      "index.ts",
      'import { Helper } from "fixture";\nexport const helper = new Helper(ambient);\n',
    );
    write("config/types/fixture/index.d.ts", "declare const ambient: number;\n");
    chmodSync(cwd, 0o555);
    try {
      const configured = run(["check"]);
      assert.equal(configured.status, 0, configured.stdout + configured.stderr);
      assert.ok(readdirSync(cwd).every((path) => !path.startsWith(".quality-")));
    } finally {
      chmodSync(cwd, 0o755);
    }
    write(base, JSON.stringify({ compilerOptions }));
    write("node_modules/@types/fixture/index.d.ts", "declare const ambient: number;\n");
    const automatic = run(["check"]);
    assert.equal(automatic.status, 0, automatic.stdout + automatic.stderr);
  },
);

await test(
  "quality preserves external nested lint and format configurations",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { track, run } = externalRepoFixture(t);
    track(".oxlintrc.jsonc", '{ // root policy\n"rules": { "no-debugger": "error" }\n}\n');
    track("packages/child/.oxlintrc.jsonc", '{"rules": {"no-debugger": "off"}}\n');
    track(".oxfmtrc.jsonc", '{ // root style\n"singleQuote": false\n}\n');
    track("packages/child/.oxfmtrc.json", '{"singleQuote":true}\n');
    track("packages/child/index.mjs", "debugger;\nexport const value = 'child';\n");
    for (const task of ["lint", "format:check"]) {
      const child = run([task]);
      assert.equal(child.status, 0, child.stdout + child.stderr);
    }
    track("root.mjs", "debugger;\nexport const value = 'root';\n");
    const lint = run(["lint"]);
    assert.equal(lint.status, 1, lint.stdout + lint.stderr);
    assert.match(lint.stdout, /no-debugger/);
    const format = run(["format:check"]);
    assert.equal(format.status, 1, format.stdout + format.stderr);
    assert.match(format.stdout, /root\.mjs/);
    assert.doesNotMatch(format.stdout, /packages\/child\/index\.mjs/);
  },
);

await test(
  "only dedicated negative type tests can explain an expected error and multiline reports exact lines",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, originalCommon, runQuality } = qualityFixture(t);
    for (const suffix of ["test-d", "spec-d"]) {
      for (const extension of ["ts", "mts", "cts"]) {
        writeFileSync(
          join(root, `example.${suffix}.${extension}`),
          '// @ts-expect-error Not number\nMath.abs("bad");\n',
        );
      }
    }
    const allowed = runQuality(originalCommon);
    assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);
    writeFileSync(
      join(root, "example.test.ts"),
      '// @ts-expect-error Not number\nMath.abs("bad");\n',
    );
    writeFileSync(
      join(root, "example.spec-d.ts"),
      '// @TS-NOCHECK\n// @ts-expect-error Too short\nMath.abs("bad");\n/* @ts-expect-error Not number\n * @ts-ignore */\n  /* @ts-ignore\n   */\n',
    );
    const rejected = runQuality(originalCommon);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.equal(
      rejected.stdout.match(/repo-policy\(ban-ts-comment\)/g)?.length,
      5,
      rejected.stdout,
    );
    const diagnostics = stripVTControlCharacters(rejected.stdout);
    // Multiline block comment starts on line 4, offending @ts-ignore is on line 5 col 4.
    assert.match(diagnostics, /example\.spec-d\.ts:5:4\b/, diagnostics);
    // Indented multiline block comment with offending @ts-ignore on line 6 (lineOffset === 0) col 6.
    assert.match(diagnostics, /example\.spec-d\.ts:6:6\b/, diagnostics);
  },
);

await test(
  "strict quality gate rejects @ts-* suppression comments and disable directives in checked .mjs files",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  async (t) => {
    const { originalCommon, runQuality, observerPath } = qualityFixture(t);

    const allowed = runQuality(`// @ts-check\n${originalCommon}`);
    assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);

    const rejected = [
      {
        name: "@ts-nocheck",
        content: `// @ts-nocheck\n${originalCommon}\n/** @type {number} */\nexport const badType = "bad";\n`,
      },
      {
        name: "@TS-NOCHECK",
        content: `// @TS-NOCHECK\n${originalCommon}\n/** @type {number} */\nexport const badType = "bad";\n`,
      },
      {
        name: "@ts-ignore",
        content: `${originalCommon}\n/** @returns {number} */\nexport function badIgnore() {\n  /** @type {number} */\n  let n = 1;\n  // @ts-ignore\n  n = "bad";\n  return n;\n}\n`,
      },
      {
        name: "multiline block @ts-ignore",
        content: `${originalCommon}\n/** @returns {number} */\nexport function badBlockIgnore() {\n  /** @type {number} */\n  let n = 1;\n  /* prose\n   * @ts-ignore */\n  n = "bad";\n  return n;\n}\n`,
      },
      {
        name: "@ts-expect-error",
        content: `${originalCommon}\n/** @returns {number} */\nexport function badExpect() {\n  /** @type {number} */\n  let n = 1;\n  // @ts-expect-error deliberate\n  n = "bad";\n  return n;\n}\n`,
      },
    ];

    const rejectedResults = await Promise.all(
      rejected.map(async ({ name, content }) => {
        const fixture = qualityFixture(t);
        writeFileSync(join(fixture.root, "scripts/validation.mjs"), content);
        const result = await spawnCapture(process.execPath, ["scripts/check-quality.mjs"], {
          cwd: fixture.root,
          env: hermeticEnv(),
        });
        return { name, result };
      }),
    );
    for (const { name, result } of rejectedResults) {
      assert.equal(result.status, 1, `${name} must fail check:quality\n${result.stdout}`);
      assert.match(result.stdout, /^lint: exit 1$/m, `${name} must fail lint\n${result.stdout}`);
      assert.match(
        result.stdout,
        /^directives: exit 0$/m,
        `${name} fixture must have no disable directives\n${result.stdout}`,
      );
      assert.match(
        result.stdout,
        /^format: exit 0$/m,
        `${name} fixture must stay formatted\n${result.stdout}`,
      );
    }

    const bypassedDirective = runQuality(
      `// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\n${originalCommon}`,
      ["lint"],
    );
    assert.equal(bypassedDirective.status, 1, bypassedDirective.stdout);
    assert.match(bypassedDirective.stdout, /^lint: exit 1$/m, bypassedDirective.stdout);
    assert.match(
      bypassedDirective.stdout + bypassedDirective.stderr,
      /Disabling repo-policy\/ban-ts-comment is prohibited/,
    );
    assert.match(bypassedDirective.stdout, /^directives: exit 1$/m, bypassedDirective.stdout);
    writeFileSync(observerPath, `// @TS-NOCHECK\n${readFileSync(observerPath, "utf8")}`);
    const observer = runQuality(originalCommon);
    assert.equal(observer.status, 1, observer.stdout);
    assert.match(observer.stdout, /repo-policy\(ban-ts-comment\)/, observer.stdout);
  },
);

await test(
  "quality CLI supports --help/-h, task selection, and rejects unknown flags or extra args",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { track, run } = externalRepoFixture(t);
    track(
      "tsconfig.json",
      JSON.stringify({ compilerOptions: baseCompilerOptions, files: ["a.ts"] }),
    );
    track("a.ts", "export const a: number = 1;\n");

    for (const flag of ["--help", "-h"]) {
      const help = run([flag]);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /^Usage: node scripts\/check-quality\.mjs/);
    }
    const unknownFlag = run(["--bogus"]);
    assert.equal(unknownFlag.status, 1);
    assert.match(unknownFlag.stderr, /Unknown option: --bogus/);

    const unknownFlagExtra = run(["--bogus", "extra"]);
    assert.equal(unknownFlagExtra.status, 1);
    assert.match(unknownFlagExtra.stderr, /Unknown option: --bogus/);

    const helpExtra = run(["--help", "extra"]);
    assert.equal(helpExtra.status, 1);
    assert.match(helpExtra.stderr, /Unexpected arguments: extra/);

    const extraArg = run(["check", "extra"]);
    assert.equal(extraArg.status, 1);
    assert.match(extraArg.stderr, /Unexpected arguments: extra/);

    const badTask = run(["nope"]);
    assert.equal(badTask.status, 1);
    assert.match(badTask.stderr, /Unknown quality check: nope/);

    for (const task of ["check", "lint", "format:check"]) {
      const ok = run([task]);
      assert.equal(ok.status, 0, `${task}:\n${ok.stdout}\n${ok.stderr}`);
    }
  },
);

await test(
  "checkQuality gates format:check on sources+records and flags unlinted scope entries",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  async () => {
    const { checkQuality } = await import("../scripts/check-quality.mjs");
    const capture = () => {
      let out = "";
      return {
        reporter: {
          write: (/** @type {string} */ text) => {
            out += text;
          },
          log: (/** @type {string} */ line) => {
            out += `${line}\n`;
          },
          error: () => {},
          errorLine: () => {},
        },
        text: () => out,
      };
    };
    const formatBuffer = capture();
    const formatOk = await checkQuality(
      { files: ["README.md"], sources: [], records: ["README.md"], configs: [] },
      "format:check",
      formatBuffer.reporter,
    );
    assert.equal(formatOk, true);
    assert.match(formatBuffer.text(), /^format: exit 0$/m);

    const lintBuffer = capture();
    const lintOk = await checkQuality(
      { files: ["README.md"], sources: ["README.md"], records: [], configs: [] },
      "lint",
      lintBuffer.reporter,
    );
    assert.equal(lintOk, false);
    assert.match(lintBuffer.text(), /scope: README\.md is outside the lint selection/);
  },
);

await test(
  "checkProgram and buildGraph keep tsBuildInfoFile and absolute output paths inside temp dir",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    const escapeDir = mkdtempSync(join(tmpdir(), "pi-quality-escape-"));
    t.after(() => rmSync(escapeDir, { recursive: true, force: true }));
    const escapedInfo = join(escapeDir, "escaped.tsbuildinfo");
    const escapedOut = join(escapeDir, "out");
    const escapedDecl = join(escapeDir, "decl");

    // Single-project checkProgram with incremental + absolute tsBuildInfoFile/outDir/declarationDir.
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          incremental: true,
          declaration: true,
          tsBuildInfoFile: escapedInfo,
          outDir: escapedOut,
          declarationDir: escapedDecl,
        },
        files: ["index.ts"],
      }),
    );
    track("index.ts", "export const value: number = 1;\n");
    const single = run(["check"]);
    assert.equal(single.status, 0, single.stdout + single.stderr);
    assert.deepEqual(readdirSync(escapeDir), []);

    // Referenced solution buildGraph with absolute outDir/declarationDir/tsBuildInfoFile + dash-prefixed project.
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./-pkg" }] }));
    track(
      "-pkg/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          composite: true,
          declaration: true,
          outDir: escapedOut,
          declarationDir: escapedDecl,
          tsBuildInfoFile: escapedInfo,
        },
        files: ["index.ts"],
      }),
    );
    track("-pkg/index.ts", "export const answer: number = 42;\n");
    rmSync(join(cwd, "index.ts"));
    execFileSync("git", ["rm", "--quiet", "index.ts"], { cwd });
    const graph = run(["check"]);
    assert.equal(graph.status, 0, graph.stdout + graph.stderr);
    assert.deepEqual(readdirSync(escapeDir), []);
  },
);

await test(
  "typecheckSolution skips extends-only base tsconfigs while keeping missing-roots enforcement",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    track(
      "tsconfig.base.json",
      `{\n  // Shared strict base without files/include/references\n  "compilerOptions": ${JSON.stringify(baseCompilerOptions)},\n}\n`,
    );
    track("dir-base/tsconfig.json", JSON.stringify({ compilerOptions: { noEmit: true } }));
    // A directory named tsconfig.json inside a base folder must not be misclassified as a tsconfig file.
    mkdirSync(join(cwd, "tsconfig.fallback/tsconfig.json"), { recursive: true });
    track(
      "tsconfig.fallback.json",
      JSON.stringify({ compilerOptions: { forceConsistentCasingInFileNames: true } }),
    );
    // Base with its own `files` must NOT be skipped by extendsOnlyBases.
    track(
      "tsconfig.owned.json",
      JSON.stringify({
        extends: "./tsconfig.base",
        compilerOptions: { noEmit: true },
        files: ["owned.ts"],
      }),
    );
    track("owned.ts", "export const owned: number = 1;\n");
    track(
      "pkg/tsconfig.json",
      JSON.stringify({
        extends: ["../tsconfig.base", "../dir-base/tsconfig", "../tsconfig.fallback"],
        files: ["index.ts"],
      }),
    );
    track("pkg/index.ts", "export const ok: number = 1;\n");
    track(
      "sub/tsconfig.json",
      JSON.stringify({ extends: "../tsconfig.owned.json", files: ["sub.ts"] }),
    );
    track("sub/sub.ts", "export const sub: number = 2;\n");
    // Non-tsconfig* referenced project file discovered via root references.
    track(
      "tsconfig.json",
      JSON.stringify({ files: [], references: [{ path: "./ref-pkg/project.json" }] }),
    );
    track(
      "ref-pkg/project.json",
      JSON.stringify({
        extends: "../tsconfig.base",
        compilerOptions: { composite: true, outDir: "build" },
        files: ["ref.ts"],
      }),
    );
    track("ref-pkg/ref.ts", "export const refVal: number = 3;\n");
    const pass = run(["check"]);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);

    // An unrooted source file outside all project roots must still fail missing roots.
    track("orphan.ts", "export const orphan: number = 2;\n");
    const fail = run(["check"]);
    assert.equal(fail.status, 1, fail.stdout + fail.stderr);
    assert.match(fail.stderr, /tsconfig: missing project roots: orphan\.ts/);
  },
);

await test(
  "inventory excludes nested git dirs and handles dangling/dir symlinks; baselinePolicy handles CJS .js/.jsx and multiline lines",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true, jsx: "preserve" },
        files: ["cjs.js", "cjs.jsx", "block.ts"],
      }),
    );
    // Untracked nested git repo directory must be excluded from inventory.
    const nested = join(cwd, "nested-repo");
    mkdirSync(nested);
    execFileSync("git", ["init", "--quiet"], { cwd: nested });
    writeFileSync(join(nested, "bad.ts"), "// @ts-ignore\nexport const x: number = 'bad';\n");

    // CommonJS .js and .jsx files with top-level return + @ts-comment in a string parse cleanly.
    track(
      "cjs.js",
      'const note = "@ts-ignore in string";\nif (note.length === 0) {\n  return;\n}\n',
    );
    track(
      "cjs.jsx",
      'const note = "@ts-ignore in string";\nif (note.length === 0) {\n  return <div />;\n}\n',
    );
    // Multiline block comment with offending @ts-ignore on line 4.
    track(
      "block.ts",
      "export const a: number = 1;\n/* prose\n * more\n * @ts-ignore\n */\nexport const b: number = 2;\n",
    );
    const blockResult = run(["lint"]);
    assert.equal(blockResult.status, 1, blockResult.stdout + blockResult.stderr);
    assert.match(blockResult.stderr, /block\.ts:4: repo-policy\/ban-ts-comment:/);
    assert.doesNotMatch(blockResult.stderr, /cjs\.jsx?/);
    assert.doesNotMatch(blockResult.stderr, /nested-repo/);
    assert.doesNotMatch(blockResult.stdout, /nested-repo/);

    // .mjs file with top-level return does NOT retry as commonjs and fails parse.
    track("block.ts", "export const a: number = 1;\n");
    track("bad.mjs", 'const note = "@ts-ignore";\nreturn note;\n');
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true, jsx: "preserve" },
        files: ["cjs.js", "cjs.jsx", "block.ts", "bad.mjs"],
      }),
    );
    const mjsResult = run(["lint"]);
    assert.equal(mjsResult.status, 1, mjsResult.stdout + mjsResult.stderr);
    assert.match(mjsResult.stderr, /bad\.mjs|Return statement/);

    // Dangling tracked non-source symlink is handled consistently without crashing.
    rmSync(join(cwd, "bad.mjs"));
    execFileSync("git", ["rm", "--quiet", "bad.mjs"], { cwd });
    rmSync(join(cwd, "cjs.jsx"));
    execFileSync("git", ["rm", "--quiet", "cjs.jsx"], { cwd });
    track("cjs.js", "export const ok = 1;\n");
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true },
        files: ["cjs.js", "block.ts"],
      }),
    );
    symlinkSync("./does-not-exist", join(cwd, "dangling-link"));
    execFileSync("git", ["add", "--force", "dangling-link"], { cwd });
    const withDangling = run(["check"]);
    assert.equal(withDangling.status, 0, withDangling.stdout + withDangling.stderr);

    // Tracked dangling .ts symlink reports missing symlink target cleanly during lint.
    symlinkSync("./missing-target.ts", join(cwd, "dangling.ts"));
    execFileSync("git", ["add", "--force", "dangling.ts"], { cwd });
    const danglingLint = run(["lint"]);
    assert.equal(danglingLint.status, 1, danglingLint.stdout + danglingLint.stderr);
    assert.match(danglingLint.stderr, /dangling\.ts: missing symlink target/);
    rmSync(join(cwd, "dangling.ts"));
    execFileSync("git", ["rm", "--quiet", "dangling.ts"], { cwd });

    // Tracked directory-target .ts symlink reports expected a regular file without EISDIR crash.
    mkdirSync(join(cwd, "dir-target"));
    symlinkSync("./dir-target", join(cwd, "dir-link.ts"), "dir");
    execFileSync("git", ["add", "--force", "dir-link.ts"], { cwd });
    const dirLinkLint = run(["lint"]);
    assert.equal(dirLinkLint.status, 1, dirLinkLint.stdout + dirLinkLint.stderr);
    assert.match(dirLinkLint.stderr, /dir-link\.ts: expected a regular file/);
    assert.doesNotMatch(dirLinkLint.stderr, /EISDIR/);
    rmSync(join(cwd, "dir-link.ts"));
    execFileSync("git", ["rm", "--quiet", "dir-link.ts"], { cwd });

    // Tracked symlink loop .ts reports missing symlink target without uncaught ELOOP crash.
    symlinkSync("./loop.ts", join(cwd, "loop.ts"));
    execFileSync("git", ["add", "--force", "loop.ts"], { cwd });
    const loopLint = run(["lint"]);
    assert.equal(loopLint.status, 1, loopLint.stdout + loopLint.stderr);
    assert.match(loopLint.stderr, /loop\.ts: missing symlink target/);
    assert.doesNotMatch(loopLint.stderr, /ELOOP/);
    rmSync(join(cwd, "loop.ts"));
    execFileSync("git", ["rm", "--quiet", "loop.ts"], { cwd });

    // Symlink loop in extends target does not crash resolveLocalExtend with uncaught ELOOP.
    symlinkSync("./loop-base.json", join(cwd, "loop-base.json"));
    execFileSync("git", ["add", "--force", "loop-base.json"], { cwd });
    track(
      "tsconfig.json",
      JSON.stringify({
        extends: "./loop-base",
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true },
        files: ["cjs.js", "block.ts"],
      }),
    );
    const loopExtendCheck = run(["check"]);
    assert.equal(loopExtendCheck.status, 1, loopExtendCheck.stdout + loopExtendCheck.stderr);
    assert.match(loopExtendCheck.stdout, /compiler config: exit /);
    assert.doesNotMatch(loopExtendCheck.stderr, /ELOOP/);
  },
);

await test(
  "programFiles preserves tracked symlinked source filenames without false outside-program errors",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    track("real.ts", "export const realValue: number = 1;\n");
    symlinkSync("./real.ts", join(cwd, "link.ts"));
    execFileSync("git", ["add", "--force", "link.ts"], { cwd });
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, noEmit: true },
        files: ["real.ts", "link.ts"],
      }),
    );
    const result = run(["check"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stdout, /outside the compiler program/);
  },
);

await test(
  "buildGraph preserves gitignored/outside symlinks, @scope/pkg, pnpm .pnpm links, and hoisted node_modules",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    const outsidePkg = mkdtempSync(join(tmpdir(), "pi-quality-outside-"));
    t.after(() => rmSync(outsidePkg, { recursive: true, force: true }));
    writeFileSync(
      join(outsidePkg, "package.json"),
      '{"name":"outside-dep","types":"index.d.ts"}\n',
    );
    writeFileSync(join(outsidePkg, "index.d.ts"), "export declare const outsideValue: number;\n");
    writeFileSync(join(outsidePkg, "shared-source.ts"), "export const externalSrc: number = 7;\n");

    track(".gitignore", "node_modules/\ngenerated/\n");
    mkdirSync(join(cwd, "generated/gen-pkg"), { recursive: true });
    writeFileSync(
      join(cwd, "generated/gen-pkg/package.json"),
      '{"name":"gen-pkg","types":"index.d.ts"}\n',
    );
    writeFileSync(
      join(cwd, "generated/gen-pkg/index.d.ts"),
      "export declare const genValue: number;\n",
    );
    writeFileSync(
      join(cwd, "generated/gen-helper.d.ts"),
      "export declare const genHelper: number;\n",
    );

    const project = {
      compilerOptions: { ...baseCompilerOptions, composite: true, rootDir: ".", outDir: "build" },
      files: ["index.ts"],
    };
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./app" }] }));
    track("lib/tsconfig.json", JSON.stringify(project));
    track("lib/package.json", '{"name":"ws-lib","types":"build/index.d.ts"}\n');
    track("lib/index.ts", "export const libValue: number = 1;\n");
    track(
      "app/tsconfig.json",
      JSON.stringify({
        ...project,
        files: ["index.ts", "outside-src.ts", "gen-helper.d.ts"],
        references: [{ path: "../lib" }],
      }),
    );
    // Tracked relative source symlinks targeting outside root and a gitignored file.
    mkdirSync(join(cwd, "app"), { recursive: true });
    symlinkSync(
      relative(join(cwd, "app"), join(outsidePkg, "shared-source.ts")),
      join(cwd, "app/outside-src.ts"),
    );
    symlinkSync("../generated/gen-helper.d.ts", join(cwd, "app/gen-helper.d.ts"));
    execFileSync("git", ["add", "--force", "app/outside-src.ts", "app/gen-helper.d.ts"], { cwd });
    track(
      "app/index.ts",
      [
        'import { libValue } from "ws-lib";',
        'import { genValue } from "gen-pkg";',
        'import { outsideValue } from "outside-dep";',
        'import { scopedValue } from "@scope/dep";',
        'import { peerValue } from "peer-dep";',
        'import { externalSrc } from "./outside-src";',
        'import { genHelper } from "./gen-helper";',
        "export const total: number =",
        "  libValue + genValue + outsideValue + scopedValue + peerValue + externalSrc + genHelper;",
        "",
      ].join("\n"),
    );

    mkdirSync(join(cwd, "node_modules/@scope/dep"), { recursive: true });
    writeFileSync(
      join(cwd, "node_modules/@scope/dep/package.json"),
      '{"name":"@scope/dep","types":"index.d.ts"}\n',
    );
    writeFileSync(
      join(cwd, "node_modules/@scope/dep/index.d.ts"),
      "export declare const scopedValue: number;\n",
    );

    // pnpm-style .pnpm store layout where peer-dep imports workspace peer ws-lib.
    const pnpmPkg = join(cwd, "node_modules/.pnpm/peer-dep@1.0.0/node_modules/peer-dep");
    mkdirSync(pnpmPkg, { recursive: true });
    writeFileSync(join(pnpmPkg, "package.json"), '{"name":"peer-dep","types":"index.d.ts"}\n');
    writeFileSync(
      join(pnpmPkg, "index.d.ts"),
      'import { libValue } from "ws-lib";\nexport declare const peerValue: typeof libValue;\n',
    );
    symlinkSync(
      "../../../../lib",
      join(cwd, "node_modules/.pnpm/peer-dep@1.0.0/node_modules/ws-lib"),
      "dir",
    );
    symlinkSync(
      ".pnpm/peer-dep@1.0.0/node_modules/peer-dep",
      join(cwd, "node_modules/peer-dep"),
      "dir",
    );

    // Tracked workspace link (redirects into staged tree -> sets hasWorkspaces = true).
    symlinkSync("../lib", join(cwd, "node_modules/ws-lib"), "dir");
    // Gitignored workspace dir link (target absent in staged tree -> preserves working target).
    symlinkSync("../generated/gen-pkg", join(cwd, "node_modules/gen-pkg"), "dir");
    // Relative symlink pointing outside root (must NOT be broken by verbatimSymlinks copy).
    const relOutside = relative(join(cwd, "node_modules"), outsidePkg);
    symlinkSync(relOutside, join(cwd, "node_modules/outside-dep"), "dir");

    const result = run(["check"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  },
);

await test(
  "buildGraph stages hoisted ancestor node_modules for nested packages",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    track(".gitignore", "packages/node_modules/\n");
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./packages/app" }] }));
    track(
      "packages/app/tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, composite: true, rootDir: "src", outDir: "out" },
        files: ["src/index.ts"],
      }),
    );
    track(
      "packages/app/src/index.ts",
      'import { hoisted } from "hoisted-dep";\nexport const value: number = hoisted;\n',
    );
    // No tracked files exist directly in packages/; node_modules is hoisted there.
    mkdirSync(join(cwd, "packages/node_modules/hoisted-dep"), { recursive: true });
    writeFileSync(
      join(cwd, "packages/node_modules/hoisted-dep/package.json"),
      '{"name":"hoisted-dep","types":"index.d.ts"}\n',
    );
    writeFileSync(
      join(cwd, "packages/node_modules/hoisted-dep/index.d.ts"),
      "export declare const hoisted: number;\n",
    );

    const result = run(["check"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  },
);

await test(
  "escapesDirectory catches symlinked output dirs and checkProgram handles explicit and omitted rootDir",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    const outsideDir = mkdtempSync(join(tmpdir(), "pi-quality-symlink-escape-"));
    t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
    const canonicalTmp = realpathSync.native(tmpdir());

    // 1) Root solution referencing ./pkg forces buildGraph emit; tracked symlink pkg/dist -> outsideDir must be redirected.
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
    mkdirSync(join(cwd, "pkg"), { recursive: true });
    symlinkSync(outsideDir, join(cwd, "pkg/dist"), "dir");
    execFileSync("git", ["add", "pkg/dist"], { cwd });
    track(
      "pkg/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          composite: true,
          outDir: "./dist",
          tsBuildInfoFile: "./dist/pkg.tsbuildinfo",
        },
        files: ["index.ts"],
      }),
    );
    track("pkg/index.ts", "export const escaped: number = 1;\n");

    // 2) Cross-dir tsconfig without explicit rootDir (or outDir) referencing ../shared/a.ts must NOT fail TS6059.
    track("shared/a.ts", "export const sharedValue: number = 42;\n");
    track(
      "app/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          noEmit: true,
        },
        include: ["src", "../shared"],
      }),
    );
    track(
      "app/src/index.ts",
      'import { sharedValue } from "../../shared/a";\nexport const appValue: number = sharedValue;\n',
    );

    // 3) Single-project checkProgram with explicit relative rootDir.
    track(
      "relroot/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          noEmit: true,
          rootDir: "./src",
        },
        files: ["src/index.ts"],
      }),
    );
    track("relroot/src/index.ts", "export const relRootValue: number = 99;\n");

    const result = run(["check"], { TMPDIR: canonicalTmp });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readdirSync(outsideDir).length, 0);
  },
);

await test(
  "buildGraph handles >32-segment symlink outDir, link/.. escape, regular-file dist (ENOTDIR), and symlink cycle (ELOOP)",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const canonicalTmp = realpathSync.native(tmpdir());

    // 1) >32-segment symlink outDir and link/.. symlink escape under canonical TMPDIR.
    {
      const { cwd, track, run } = externalRepoFixture(t);
      const outsideDir = mkdtempSync(join(tmpdir(), "pi-quality-deep-escape-"));
      t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
      const outsideSub = join(outsideDir, "sub");
      mkdirSync(outsideSub);
      const deepSegments = Array.from({ length: 35 }, (_, i) => `s${String(i).padStart(2, "0")}`);

      track(
        "tsconfig.json",
        JSON.stringify({
          files: [],
          references: [{ path: "./pkg" }, { path: "./dotdot" }],
        }),
      );
      mkdirSync(join(cwd, "pkg"), { recursive: true });
      symlinkSync(outsideDir, join(cwd, "pkg/dist"), "dir");
      execFileSync("git", ["add", "pkg/dist"], { cwd });
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: {
            ...baseCompilerOptions,
            composite: true,
            outDir: `./dist/${deepSegments.join("/")}`,
          },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", "export const deepValue: number = 1;\n");

      // Symlink target with `inner/..` where `inner` points to outsideDir/sub must not lexically collapse before following `inner`.
      mkdirSync(join(cwd, "dotdot"), { recursive: true });
      symlinkSync(outsideSub, join(cwd, "dotdot/inner"), "dir");
      symlinkSync("./inner/../escaped", join(cwd, "dotdot/out"), "dir");
      execFileSync("git", ["add", "dotdot/inner", "dotdot/out"], { cwd });
      track(
        "dotdot/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "./out" },
          files: ["index.ts"],
        }),
      );
      track("dotdot/index.ts", "export const dotdotValue: number = 2;\n");

      const result = run(["check"], { TMPDIR: canonicalTmp });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(readdirSync(outsideDir), ["sub"]);
      assert.deepEqual(readdirSync(outsideSub), []);
    }

    // 2) Regular-file dist (ENOTDIR) does not crash canonicalPath.
    {
      const { track, run } = externalRepoFixture(t);
      track("dist", "not a directory\n");
      track(
        "tsconfig.json",
        JSON.stringify({
          compilerOptions: { outDir: "./dist/sub" },
          files: [],
          references: [{ path: "./pkg" }],
        }),
      );
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "./build" },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", "export const ok: number = 1;\n");

      const result = run(["check"], { TMPDIR: canonicalTmp });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }

    // 3) Symlink cycle (ELOOP) in outDir is detected and sandboxed without hanging or crashing.
    {
      const { cwd, track, run } = externalRepoFixture(t);
      track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
      mkdirSync(join(cwd, "pkg"), { recursive: true });
      symlinkSync("./loop", join(cwd, "pkg/dist"), "dir");
      symlinkSync("./dist", join(cwd, "pkg/loop"), "dir");
      execFileSync("git", ["add", "pkg/dist", "pkg/loop"], { cwd });
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "./dist" },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", "export const cycled: number = 1;\n");

      const result = run(["check"], { TMPDIR: canonicalTmp });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }

    // 4) POSIX literal backslash filename in symlink target is followed as one segment, not split.
    if (process.platform !== "win32") {
      const { cwd, track, run } = externalRepoFixture(t);
      const outsideDir = mkdtempSync(join(tmpdir(), "pi-quality-backslash-escape-"));
      t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
      track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
      mkdirSync(join(cwd, "pkg"), { recursive: true });
      symlinkSync(outsideDir, join(cwd, "pkg/a\\b"), "dir");
      symlinkSync("a\\b", join(cwd, "pkg/dist"), "dir");
      execFileSync("git", ["add", "pkg/a\\b", "pkg/dist"], { cwd });
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "./dist" },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", "export const backslashEscaped: number = 1;\n");

      const result = run(["check"], { TMPDIR: canonicalTmp });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(readdirSync(outsideDir), []);
    }

    // 5) Exponential non-cyclic symlink fanout (l0 -> ., l1 -> l0/l0, ...) hits hop bound without hanging.
    {
      const { cwd, track, run } = externalRepoFixture(t);
      track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
      mkdirSync(join(cwd, "pkg"), { recursive: true });
      symlinkSync(".", join(cwd, "pkg/l0"), "dir");
      for (let i = 1; i <= 20; i += 1) {
        symlinkSync(`l${String(i - 1)}/l${String(i - 1)}`, join(cwd, `pkg/l${String(i)}`), "dir");
      }
      execFileSync("git", ["add", ...Array.from({ length: 21 }, (_, i) => `pkg/l${String(i)}`)], {
        cwd,
      });
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "./l20" },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", "export const boundedFanout: number = 1;\n");

      const result = run(["check"], { TMPDIR: canonicalTmp });
      assert.equal(result.status, 0, result.stdout + result.stderr);
    }
  },
);

await test(
  "failing buildGraph and broken configs report real errors without cascading scope or lib .d.ts noise",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    // 1) Type error in buildGraph shows TS2322 without bogus outside-program or lib .d.ts listing noise.
    {
      const { track, run } = externalRepoFixture(t);
      track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
      track(
        "pkg/tsconfig.json",
        JSON.stringify({
          compilerOptions: { ...baseCompilerOptions, composite: true, outDir: "build" },
          files: ["index.ts"],
        }),
      );
      track("pkg/index.ts", 'export const broken: number = "wrong";\n');

      const result = run(["check"]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /TS2322/);
      assert.doesNotMatch(result.stdout + result.stderr, /outside the compiler program/);
      assert.doesNotMatch(result.stderr, /lib\.es\d+\.d\.ts/);
    }

    // 2) Broken project config does not cascade into missing project roots or compiler graph failure.
    {
      const { track, run } = externalRepoFixture(t);
      track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./pkg" }] }));
      track("pkg/tsconfig.json", "{ broken json\n");
      track("pkg/index.ts", "export const ok: number = 1;\n");

      const result = run(["check"]);
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.doesNotMatch(result.stderr, /missing project roots/);
      assert.doesNotMatch(result.stdout, /compiler graph:/);
    }
  },
);

await test(
  "buildGraph preserves nonignored nested node_modules without deleting through dependency symlinks",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, write, track, run } = externalRepoFixture(t);
    const project = {
      compilerOptions: { ...baseCompilerOptions, composite: true, rootDir: ".", outDir: "build" },
      files: ["index.ts"],
    };
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./app" }] }));
    track("app/tsconfig.json", JSON.stringify(project));
    track("app/index.ts", "export const ok: number = 1;\n");
    write("node_modules/a/package.json", '{"name":"a","version":"1.0.0"}\n');
    write("node_modules/a/node_modules/b/package.json", '{"name":"b","version":"1.0.0"}\n');
    write("node_modules/a/node_modules/b/sentinel.txt", "keep\n");

    const result = run(["check"], {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const nestedDir = join(cwd, "node_modules/a/node_modules/b");
    assert.equal(lstatSync(nestedDir).isDirectory(), true);
    assert.equal(lstatSync(nestedDir).isSymbolicLink(), false);
    assert.equal(readFileSync(join(nestedDir, "sentinel.txt"), "utf8"), "keep\n");
  },
);
