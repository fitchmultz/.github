import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readObject, readRecord, spawnCapture, writeJson } from "../scripts/common.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const qualityScript = join(repoRoot, "scripts/check-quality.mjs");
const hasToolchain =
  existsSync(join(repoRoot, "node_modules/jsonc-parser/package.json")) &&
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
    assert.equal(proto.own, true);
    assert.deepEqual(rawConfig.extends, ["https://example.org/tsconfig.json", 'a/*b*/c"d']);
    assert.deepEqual(rawConfig.values, [-12.5, false, null]);
    writeFileSync(file, '{"positive":1e999,"negative":-1e999}');
    assert.equal(readRawTsconfig(file)?.positive, Infinity);
    assert.equal(readRawTsconfig(file)?.negative, -Infinity);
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
  noUncheckedSideEffectImports: true,
  forceConsistentCasingInFileNames: true,
  erasableSyntaxOnly: true,
  lib: ["es2024", "ESNext.Disposable"],
};

/** @param {NodeJS.ProcessEnv} [overrides] @returns {NodeJS.ProcessEnv} */
function hermeticEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.FORCE_COLOR;
  delete env.NO_COLOR;
  delete env.NODE_OPTIONS;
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
    "fleet.json",
    "AGENTS.md",
    "docs",
    "scripts",
  ]) {
    cpSync(join(repoRoot, entry), join(root, entry), { recursive: true });
  }
  git("add", ".");
  symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
  // Local qualification receipts and copied probes are generated inputs, not maintained code.
  mkdirSync(join(root, "evidence"));
  writeFileSync(join(root, "evidence", "qualification.json"), '{"result":"passed"}\n');
  writeFileSync(join(root, "evidence", "probe.mjs"), "console.log(unknownProbe);\n");
  const commonPath = join(root, "scripts/common.mjs");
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
    const { tsCommentViolation, tsCommentViolations } =
      await import("../scripts/oxlint-ts-comments.mjs");
    for (const suffix of [
      "a.test-d.ts",
      "a.test-d.mts",
      "a.test-d.cts",
      "a.spec-d.ts",
      "a.spec-d.mts",
      "a.spec-d.cts",
    ]) {
      assert.equal(tsCommentViolation(suffix, " @ts-expect-error 1234567890 "), undefined, suffix);
      assert.equal(
        tsCommentViolation(suffix, " @ts-expect-error 123456789"),
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
        `${suffix} 9-char boundary`,
      );
      assert.equal(
        tsCommentViolation(suffix, " @ts-expect-error   123456789   "),
        "Only @ts-expect-error with a description of at least 10 characters in a *.test-d or *.spec-d TypeScript file is allowed.",
        `${suffix} trimmed 9-char boundary`,
      );
      // 10 Unicode code points (each emoji is 1 code point with /u).
      assert.equal(tsCommentViolation(suffix, " @ts-expect-error 😀😀😀😀😀😀😀😀😀😀"), undefined);
      assert.notEqual(
        tsCommentViolation(suffix, " @ts-expect-error 😀😀😀😀😀😀😀😀😀"),
        undefined,
      );
      assert.notEqual(tsCommentViolation(suffix, " @ts-ignore long description here"), undefined);
      assert.notEqual(tsCommentViolation(suffix, " @ts-nocheck long description here"), undefined);
      assert.notEqual(tsCommentViolation(suffix, " @TS-EXPECT-ERROR long description"), undefined);
    }
    for (const rejectedFile of [
      "a.test.ts",
      "a.spec.ts",
      "a.test-d.tsx",
      "a.test-d.js",
      "a.d.ts",
      "a.mjs",
    ]) {
      assert.notEqual(
        tsCommentViolation(rejectedFile, " @ts-expect-error valid ten plus chars"),
        undefined,
        rejectedFile,
      );
    }
    assert.equal(tsCommentViolation("a.ts", " @ts-check"), undefined);
    // CRLF and Unicode line separators count as single line breaks for exact line offsets.
    const crlf = tsCommentViolations("a.ts", " line 0\r\n * @ts-ignore\r\n * line 2");
    assert.equal(crlf.length, 1);
    assert.equal(crlf[0]?.lineOffset, 1);
    const ls = tsCommentViolations("a.ts", " line 0\u2028 * line 1\u2029 * @ts-nocheck");
    assert.equal(ls.length, 1);
    assert.equal(ls[0]?.lineOffset, 2);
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
    ];
    for (const option of required) {
      delete readRecord(primary.compilerOptions)[option];
    }
    delete readRecord(primary.compilerOptions).exactOptionalPropertyTypes;
    delete readRecord(primary.compilerOptions).erasableSyntaxOnly;
    readRecord(primary.compilerOptions).lib = ["ES2024"];
    writeProject(config, primary);
    const observer = join(root, "scripts/observer/tsconfig.json");
    const secondary = readObject(observer);
    secondary.compilerOptions = {
      ...readRecord(secondary.compilerOptions),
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

    track("types.d.ts", "export declare const value: number;\n");
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          ...baseCompilerOptions,
          allowJs: true,
          checkJs: true,
          skipLibCheck: true,
        },
        files: ["index.ts", "helper.mjs", "types.d.ts"],
      }),
    );
    const skipLib = run(["check"]);
    assert.equal(skipLib.status, 1, skipLib.stdout);
    assert.match(skipLib.stdout, /tsconfig\.json skips type checking: types\.d\.ts/);
  },
);

await test(
  "quality follows the Git working tree, excludes fork-pack snapshots, and rejects bulk suppressions",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, git, originalCommon, runQuality } = qualityFixture(t);
    writeFileSync(join(root, "docs/.gitignore"), "scratch.json\nscratch.mjs\n");
    writeFileSync(join(root, "docs/scratch.json"), '{"unformatted":true}\n');
    writeFileSync(join(root, "docs/scratch.mjs"), "export const n = missingName;\n");
    // Fork-pack upstream snapshots under automation must remain excluded from quality checks.
    mkdirSync(join(root, "test/fixtures/fork-pack/scripts"), { recursive: true });
    writeFileSync(
      join(root, "test/fixtures/fork-pack/scripts/upstream.mjs"),
      "// @ts-nocheck\ndebugger;\n",
    );
    git("add", "test/fixtures/fork-pack/scripts/upstream.mjs");
    const removed = join(root, "scripts/deleted.mjs");
    writeFileSync(removed, "throw new Error();\n");
    git("add", "scripts/deleted.mjs");
    rmSync(removed);
    const clean = runQuality(originalCommon);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);

    // Bulk oxlint suppressions must be rejected.
    writeFileSync(join(root, "oxlint-suppressions.json"), "{}\n");
    const suppressed = runQuality(originalCommon, ["lint"]);
    assert.equal(suppressed.status, 1, suppressed.stdout + suppressed.stderr);
    assert.match(suppressed.stderr, /Remove bulk Oxlint suppressions/);
    rmSync(join(root, "oxlint-suppressions.json"));

    // Git ignores untracked evidence, but tracked inputs still belong to the gate.
    writeFileSync(join(root, "evidence/tracked.json"), '{"unformatted":true}\n');
    git("add", "--force", "evidence/tracked.json", "evidence/probe.mjs");
    mkdirSync(join(root, ".github/actions"), { recursive: true });
    writeFileSync(
      join(root, ".github/actions/new tool.mjs"),
      'import { n } from "../../docs/scratch.mjs";\nconsole.log(n);\ndebugger;\n',
    );
    const changed = runQuality(originalCommon);
    assert.equal(changed.status, 1, changed.stdout);
    assert.match(changed.stdout, /evidence\/tracked\.json/);
    assert.match(changed.stdout, /missing project roots: evidence\/probe\.mjs/);
    assert.match(changed.stdout, /\.github\/actions\/new tool\.mjs/);
    assert.match(changed.stdout, /docs\/scratch\.mjs.*Cannot find name 'missingName'/);
    assert.match(changed.stdout, /^lint: exit 1$/m);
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
      '// @TS-NOCHECK\n// @ts-expect-error Too short\nMath.abs("bad");\n/* @ts-expect-error Not number\n * @ts-ignore */\n',
    );
    const rejected = runQuality(originalCommon);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.equal(
      rejected.stdout.match(/repo-policy\(ban-ts-comment\)/g)?.length,
      4,
      rejected.stdout,
    );
    // Multiline block comment starts on line 4, offending @ts-ignore is on line 5.
    assert.match(rejected.stdout, /example\.spec-d\.ts:5:/, rejected.stdout);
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
        writeFileSync(join(fixture.root, "scripts/common.mjs"), content);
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
        /^format: exit 0$/m,
        `${name} fixture must stay formatted\n${result.stdout}`,
      );
    }

    const bypassedDirective = runQuality(
      `// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\n${originalCommon}`,
    );
    assert.equal(bypassedDirective.status, 1, bypassedDirective.stdout);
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
    const { track, run } = externalRepoFixture(t);
    track(
      "tsconfig.base.json",
      `{\n  // Shared strict base without files/include/references\n  "compilerOptions": ${JSON.stringify(baseCompilerOptions)},\n}\n`,
    );
    track(
      "pkg/tsconfig.json",
      JSON.stringify({ extends: "../tsconfig.base.json", files: ["index.ts"] }),
    );
    track("pkg/index.ts", "export const ok: number = 1;\n");
    const pass = run(["check"]);
    assert.equal(pass.status, 0, pass.stdout + pass.stderr);

    // An unrooted source file outside pkg/tsconfig.json must still fail missing roots.
    track("orphan.ts", "export const orphan: number = 2;\n");
    const fail = run(["check"]);
    assert.equal(fail.status, 1, fail.stdout + fail.stderr);
    assert.match(fail.stderr, /tsconfig: missing project roots: orphan\.ts/);
  },
);

await test(
  "inventory excludes nested git dirs and handles dangling symlinks; baselinePolicy handles CJS return and multiline lines",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, write, track, run } = externalRepoFixture(t);
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true },
        files: ["cjs.js", "block.ts"],
      }),
    );
    // Untracked nested git repo directory must be excluded from inventory.
    const nested = join(cwd, "nested-repo");
    mkdirSync(nested);
    execFileSync("git", ["init", "--quiet"], { cwd: nested });
    writeFileSync(join(nested, "bad.ts"), "export const x: number = 'bad';\n");

    // CommonJS .js file with top-level return + @ts-comment in a string (no directive) parses cleanly.
    track(
      "cjs.js",
      'const note = "@ts-ignore in string";\nif (note.length === 0) {\n  return;\n}\n',
    );
    // Multiline block comment with offending @ts-ignore on line 4.
    track(
      "block.ts",
      "export const a: number = 1;\n/* prose\n * more\n * @ts-ignore\n */\nexport const b: number = 2;\n",
    );
    const blockResult = run(["lint"]);
    assert.equal(blockResult.status, 1, blockResult.stdout + blockResult.stderr);
    assert.match(blockResult.stderr, /block\.ts:4: repo-policy\/ban-ts-comment:/);
    assert.doesNotMatch(blockResult.stderr, /cjs\.js/);

    // .mjs file with top-level return does NOT retry as commonjs and fails parse.
    track("block.ts", "export const a: number = 1;\n");
    track("bad.mjs", 'const note = "@ts-ignore";\nreturn note;\n');
    track(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { ...baseCompilerOptions, allowJs: true, checkJs: true },
        files: ["cjs.js", "block.ts", "bad.mjs"],
      }),
    );
    const mjsResult = run(["lint"]);
    assert.equal(mjsResult.status, 1, mjsResult.stdout + mjsResult.stderr);
    assert.match(mjsResult.stderr, /bad\.mjs|Return statement/);

    // Dangling tracked non-source symlink is handled consistently without crashing.
    rmSync(join(cwd, "bad.mjs"));
    execFileSync("git", ["rm", "--quiet", "bad.mjs"], { cwd });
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
    write("dangling-ts-note.txt", "ok\n");
  },
);

await test(
  "buildGraph preserves gitignored workspace symlinks and relative symlinks pointing outside root",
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

    const project = {
      compilerOptions: { ...baseCompilerOptions, composite: true, rootDir: ".", outDir: "build" },
      files: ["index.ts"],
    };
    track("tsconfig.json", JSON.stringify({ files: [], references: [{ path: "./app" }] }));
    track("lib/tsconfig.json", JSON.stringify(project));
    track("lib/package.json", '{"name":"ws-lib","types":"build/index.d.ts"}\n');
    track("lib/index.ts", "export const libValue: number = 1;\n");
    track("app/tsconfig.json", JSON.stringify({ ...project, references: [{ path: "../lib" }] }));
    track(
      "app/index.ts",
      'import { libValue } from "ws-lib";\nimport { genValue } from "gen-pkg";\nimport { outsideValue } from "outside-dep";\nexport const total: number = libValue + genValue + outsideValue;\n',
    );

    mkdirSync(join(cwd, "node_modules"), { recursive: true });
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
  "escapesDirectory catches symlinked output dirs and checkProgram omits undefined rootDir for cross-dir sources",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { cwd, track, run } = externalRepoFixture(t);
    const outsideDir = mkdtempSync(join(tmpdir(), "pi-quality-symlink-escape-"));
    t.after(() => rmSync(outsideDir, { recursive: true, force: true }));

    // 1) Tracked symlink pkg/dist -> outsideDir must be canonicalized and redirected into temp dir.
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

    const result = run(["check"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readdirSync(outsideDir).length, 0);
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
