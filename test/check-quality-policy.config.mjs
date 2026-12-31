import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkQuality, readRawTsconfig } from "../scripts/check-quality.mjs";
import { readObject } from "../scripts/json-io.mjs";
import { readRecord } from "../scripts/validation.mjs";
import { strictCompilerOptions } from "./fixtures/baseline-fixture.mjs";
import { qualityCheckout } from "./fixtures/check-quality-fixture.mjs";

await test("readRawTsconfig parses JSONC safely and rejects non-object or JS syntax", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "raw-tsconfig-"));
  const file = join(fixture.path, "tsconfig.json");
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
  const raw = readRawTsconfig(file);
  assert.ok(raw !== undefined);
  assert.equal(Object.getPrototypeOf(raw), null);
  assert.equal(Object.hasOwn(raw, "__proto__"), true);
  const proto = readRecord(raw["__proto__"]);
  assert.equal(Object.getPrototypeOf(proto), null);
  assert.equal(proto["own"], true);
  assert.deepEqual(raw["extends"], ["https://example.org/tsconfig.json", 'a/*b*/c"d']);
  assert.deepEqual(raw["values"], [-12.5, false, null]);

  for (const invalid of [
    "",
    "[]",
    '{ "a": }',
    "{ a: 1 }",
    '{ "a": foo() }',
    '{}); sideEffect(); ({ "a": 1 }',
  ]) {
    writeFileSync(file, invalid);
    assert.equal(readRawTsconfig(file), undefined, invalid);
  }
});

await test("CLI handles help flags and rejects invalid options, extra arguments, and unknown tasks", (t) => {
  const { run } = qualityCheckout(t);
  for (const flag of ["--help", "-h"]) {
    const { stdout } = run(0, flag);
    assert.match(stdout, /^Usage: node scripts\/check-quality\.mjs/);
  }
  /** @type {readonly [readonly string[], RegExp][]} */
  const errors = [
    [["--bogus"], /Unknown option: --bogus/],
    [["--bogus", "extra"], /Unknown option: --bogus/],
    [["--help", "extra"], /Unexpected arguments: extra/],
    [["check", "extra"], /Unexpected arguments: extra/],
    [["nope"], /Unknown quality check: nope/],
  ];
  for (const [args, pattern] of errors) {
    assert.match(run(1, ...args).stderr, pattern, args.join(" "));
  }
});

await test("checkQuality runs format:check on records-only scope and flags unlinted sources", async () => {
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
});

await test("automation check rejects weakened compiler options and unrooted sources across both projects", (t) => {
  const { cwd, git, json, run, write } = qualityCheckout(t, "automation");
  write("index.ts", "export const value: number = 1;\n");
  write("scripts/observer/observe.ts", "export const observed: number = 1;\n");
  write("evidence/probe.mjs", "export const probe = 1;\n");
  git("add", "--force", "evidence/probe.mjs");

  const primary = readObject(join(cwd, "tsconfig.json"));
  const primaryOptions = readRecord(primary["compilerOptions"]);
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
    "exactOptionalPropertyTypes",
    "erasableSyntaxOnly",
  ];
  for (const option of required) {
    delete primaryOptions[option];
  }
  primaryOptions["lib"] = ["ES2024"];
  primaryOptions["allowUnusedLabels"] = true;
  delete primaryOptions["allowUnreachableCode"];
  json("tsconfig.json", primary);

  const observer = readObject(join(cwd, "scripts/observer/tsconfig.json"));
  observer["compilerOptions"] = {
    ...readRecord(observer["compilerOptions"]),
    strict: false,
    strictNullChecks: true,
    noUncheckedIndexedAccess: false,
  };
  json("scripts/observer/tsconfig.json", observer);

  const { log } = run(1, "check");
  assert.doesNotMatch(log, /: exit [^0]/);
  for (const option of required) {
    assert.ok(log.includes(option), log);
  }
  assert.match(log, /^\.\/tsconfig\.json: .*ES2025 or ESNext.*ESNext\.Disposable/m);
  assert.match(log, /^\.\/tsconfig\.json: must disable allowUnusedLabels, allowUnreachableCode/m);
  assert.match(log, /^\.\/tsconfig\.json is missing project roots: evidence\/probe\.mjs/m);
  assert.match(
    log,
    /^scripts\/observer\/tsconfig\.json: .*strict.*noUncheckedIndexedAccess.*exactOptionalPropertyTypes/m,
  );
});

await test("caller check rejects strict-family overrides, inherited/referenced strict:false, and unchecked files", (t) => {
  const { json, project, solution, run, write } = qualityCheckout(t);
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
  project(
    "strict/tsconfig.json",
    ["index.ts"],
    Object.fromEntries(strictFamily.map((option) => [option, false])),
  );
  write("strict/index.ts", "export const value: number = 1;\n");

  json("base.json", { compilerOptions: { ...strictCompilerOptions, strict: false } });
  json("inherited/tsconfig.json", { extends: "../base.json", files: ["index.ts"] });
  write("inherited/index.ts", "export const value: number = 1;\n");

  json("strict-base.json", { compilerOptions: strictCompilerOptions });
  solution("./extra.json");
  json("extra.json", {
    extends: "./strict-base.json",
    compilerOptions: { composite: true, outDir: "build", strict: false },
    files: ["extra/index.ts"],
  });
  write("extra/index.ts", "export const value: number = 1;\n");

  project("nocheck/tsconfig.json", ["index.ts"], { noCheck: true });
  write("nocheck/index.ts", "export const value: number = 1;\n");

  project("no-checkjs/tsconfig.json", ["index.ts", "helper.mjs"], {
    allowJs: true,
    checkJs: false,
  });
  write("no-checkjs/index.ts", "export const value: number = 1;\n");
  write("no-checkjs/helper.mjs", "export const helper = 1;\n");

  project("no-allowjs/tsconfig.json", ["index.ts", "helper.mjs"], {
    allowJs: false,
    checkJs: true,
  });
  write("no-allowjs/index.ts", "export const value: number = 1;\n");
  write("no-allowjs/helper.mjs", "export const helper = 1;\n");

  project(
    "skiplib/tsconfig.json",
    ["index.ts", "style.d.css.ts", "types.d.ts", "types.d.mts", "types.d.cts"],
    { skipLibCheck: true },
  );
  write("skiplib/index.ts", "export const value: number = 1;\n");
  write("skiplib/types.d.ts", "export declare const value: number;\n");
  write("skiplib/types.d.mts", "export declare const mtsValue: number;\n");
  write("skiplib/types.d.cts", "export declare const ctsValue: number;\n");
  write(
    "skiplib/style.d.css.ts",
    "declare const styles: MissingStyleType;\nexport default styles;\n",
  );

  const { log } = run(1, "check");
  for (const option of strictFamily) {
    assert.ok(log.includes(option), `expected ${option} in:\n${log}`);
  }
  assert.match(log, /^inherited\/tsconfig\.json: must enable strict$/m);
  assert.match(log, /^extra\.json: must enable strict$/m);
  assert.match(log, /nocheck\/tsconfig\.json skips type checking: nocheck\/index\.ts/);
  assert.match(log, /no-checkjs\/tsconfig\.json skips type checking: no-checkjs\/helper\.mjs/);
  assert.match(log, /no-allowjs\/tsconfig\.json skips type checking: no-allowjs\/helper\.mjs/);
  assert.match(
    log,
    /skiplib\/tsconfig\.json skips type checking: skiplib\/style\.d\.css\.ts skiplib\/types\.d\.cts skiplib\/types\.d\.mts skiplib\/types\.d\.ts/,
  );
});

await test("typecheckSolution skips extends-only bases, catches orphans, and survives extends ELOOP", (t) => {
  const { cwd, git, json, link, run, write } = qualityCheckout(t);
  write(
    "tsconfig.base.json",
    `{\n  // Shared strict base\n  "compilerOptions": ${JSON.stringify(strictCompilerOptions)},\n}\n`,
  );
  json("dir-base/tsconfig.json", { compilerOptions: { noEmit: true } });
  // Directory named tsconfig.json must not shadow fallback .json file resolution.
  mkdirSync(join(cwd, "tsconfig.fallback/tsconfig.json"), { recursive: true });
  json("tsconfig.fallback.json", { compilerOptions: { forceConsistentCasingInFileNames: true } });
  json("tsconfig.owned.json", {
    extends: "./tsconfig.base",
    compilerOptions: { noEmit: true },
    files: ["owned.ts"],
  });
  write("owned.ts", "export const owned: number = 1;\n");
  json("pkg/tsconfig.json", {
    extends: ["../tsconfig.base", "../dir-base/tsconfig", "../tsconfig.fallback"],
    files: ["index.ts"],
  });
  write("pkg/index.ts", "export const ok: number = 1;\n");
  json("sub/tsconfig.json", { extends: "../tsconfig.owned.json", files: ["sub.ts"] });
  write("sub/sub.ts", "export const sub: number = 2;\n");
  json("tsconfig.json", { files: [], references: [{ path: "./ref-pkg/project.json" }] });
  json("ref-pkg/project.json", {
    extends: "../tsconfig.base",
    compilerOptions: { composite: true, outDir: "build" },
    files: ["ref.ts"],
  });
  write("ref-pkg/ref.ts", "export const refVal: number = 3;\n");
  run(0, "check");

  write("orphan.ts", "export const orphan: number = 2;\n");
  assert.match(run(1, "check").stderr, /tsconfig: missing project roots: orphan\.ts/);

  link("loop-base.json", "./loop-base.json");
  git("add", "loop-base.json");
  json("pkg/tsconfig.json", {
    extends: "../loop-base",
    compilerOptions: strictCompilerOptions,
    files: ["index.ts"],
  });
  const loop = run(1, "check");
  assert.match(loop.stdout, /compiler config: exit /);
  assert.doesNotMatch(loop.stderr, /ELOOP/);
});
