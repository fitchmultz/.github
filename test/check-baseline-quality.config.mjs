import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  baselineCheckout,
  baselineLink,
  strictCompilerOptions,
} from "./fixtures/baseline-fixture.mjs";

await test("baseline enforces external caller quality, documented local lint exceptions, and ban-ts-comment", (t) => {
  const { track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track(".oxlintrc.json", '{"rules":{"no-control-regex":"error"}}');
  track(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: { ...strictCompilerOptions, allowJs: true, checkJs: true, noEmit: true },
      files: ["index.ts", "module.mjs", "index.test-d.ts"],
    }),
  );
  const controlRegex = "export const control = /[\\x00-\\x1f]/;\n";
  const documentedException =
    "// oxlint-disable-next-line no-control-regex -- QX-001: Reject ASCII control characters.\n";
  track("index.ts", documentedException + controlRegex);
  track("module.mjs", 'export const example = "// @ts-nocheck";\n');
  track("index.test-d.ts", '// @ts-expect-error Requires a number\nMath.abs("bad");\n');
  run(0);

  // Unexempted lint rule, formatting, and TypeScript suppression comments (including disable bypass) fail.
  track("index.ts", controlRegex);
  assert.match(run(1), /no-control-regex/);

  track("index.ts", documentedException + controlRegex);
  track("module.mjs", "// @ts-nocheck\nexport const value = 1;\n");
  assert.match(run(1), /module\.mjs:1: repo-policy\/ban-ts-comment:/);

  track("module.mjs", "export const value = 1;\n");
  track(
    "index.ts",
    '// oxlint-disable-next-line repo-policy/ban-ts-comment\n// @ts-nocheck\nexport const value: number = "bad";\n',
  );
  assert.match(run(1), /index\.ts:2: repo-policy\/ban-ts-comment:/);

  track("index.ts", "// @TS-IGNORE\nexport const value = 1;\n");
  assert.match(run(1), /index\.ts:1: repo-policy\/ban-ts-comment:/);

  track("index.ts", "export const value=1\n");
  assert.match(run(1), /format: exit 1/);

  // Caller-disabled rules stay disabled while ban-ts-comment remains enforced.
  track(".oxlintrc.json", '{"rules":{"no-control-regex":"off"}}');
  track("index.ts", controlRegex);
  run(0);
  track("index.ts", `// @ts-nocheck\n${controlRegex}`);
  assert.match(run(1), /index\.ts:1: repo-policy\/ban-ts-comment:/);
});

await test("standalone nested projects resolve only their own installed ambient types without emitting", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track(
    "pkg/tsconfig.json",
    JSON.stringify({ compilerOptions: { ...strictCompilerOptions, types: ["local"] } }),
  );
  track("pkg/index.ts", "export const value: number = ambient;\n");
  const types = join(cwd, "pkg/node_modules/@types/local");
  mkdirSync(types, { recursive: true });
  writeFileSync(join(types, "index.d.ts"), "declare const ambient: number;\n");
  run(0);

  writeFileSync(join(types, "index.d.ts"), "declare const ambient: string;\n");
  assert.match(run(1), /TS2322/);
  assert.deepEqual(
    readdirSync(join(cwd, "pkg")).sort((a, b) => a.localeCompare(b)),
    ["index.ts", "node_modules", "tsconfig.json"],
  );
});

await test("solution builds resolve workspace packages, ignore stale outputs, catch cycles, and leave no artifacts", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  track("tsconfig.json", '{"files":[],"references":[{"path":"./app"}]}');
  const project = {
    compilerOptions: {
      ...strictCompilerOptions,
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
  assert.deepEqual(
    readdirSync(join(cwd, "app")).sort((a, b) => a.localeCompare(b)),
    ["index.ts", "node_modules", "tsconfig.json"],
  );
  assert.deepEqual(
    readdirSync(join(cwd, "lib")).sort((a, b) => a.localeCompare(b)),
    ["index.ts", "package.json", "tsconfig.json"],
  );
});
