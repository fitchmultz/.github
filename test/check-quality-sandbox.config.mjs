import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { strictCompilerOptions } from "./fixtures/baseline-fixture.mjs";
import { qualityCheckout } from "./fixtures/check-quality-fixture.mjs";

await test("checkProgram resolves base paths and ambient types in a read-only caller checkout", (t) => {
  const { cwd, json, run, write } = qualityCheckout(t);
  write(".gitignore", "node_modules/\nconfig/types/\n");
  const compilerOptions = {
    ...strictCompilerOptions,
    lib: ["esnext", "ESNext.Disposable"],
    module: "ESNext",
    erasableSyntaxOnly: false,
    types: ["fixture"],
    paths: { fixture: ["../helper.ts"] },
  };
  json("config/compiler.json", { compilerOptions: { ...compilerOptions, typeRoots: ["./types"] } });
  json("tsconfig.json", { extends: "./config/compiler.json", files: ["index.ts", "helper.ts"] });
  write("helper.ts", "export class Helper { constructor(public value: number) {} }\n");
  write(
    "index.ts",
    'import { Helper } from "fixture";\nexport const helper = new Helper(ambient);\n',
  );
  write("config/types/fixture/index.d.ts", "declare const ambient: number;\n");

  chmodSync(cwd, 0o555);
  try {
    run(0, "check");
    assert.ok(readdirSync(cwd).every((entry) => !entry.startsWith(".quality-")));
  } finally {
    chmodSync(cwd, 0o755);
  }

  json("config/compiler.json", { compilerOptions });
  write("node_modules/@types/fixture/index.d.ts", "declare const ambient: number;\n");
  run(0, "check");
});

await test("checkProgram and buildGraph sandbox absolute/symlinked outputs and preserve rootDir and source symlinks", (t) => {
  const { scratch, git, json, link, project, solution, run, write } = qualityCheckout(t);
  const outside = join(scratch, "outside");
  mkdirSync(outside);
  const escaped = {
    tsBuildInfoFile: join(outside, "escaped.tsbuildinfo"),
    outDir: join(outside, "out"),
    declarationDir: join(outside, "decl"),
  };

  // Single-project checkProgram with absolute outputs + cross-dir omitted rootDir + explicit rootDir + tracked source symlink.
  project("single/tsconfig.json", ["index.ts"], {
    incremental: true,
    declaration: true,
    ...escaped,
  });
  write("single/index.ts", "export const singleValue: number = 1;\n");

  write("shared/a.ts", "export const sharedValue: number = 42;\n");
  json("app/tsconfig.json", {
    compilerOptions: { ...strictCompilerOptions, noEmit: true },
    include: ["src", "../shared"],
  });
  write(
    "app/src/index.ts",
    'import { sharedValue } from "../../shared/a";\nexport const appValue: number = sharedValue;\n',
  );

  write("relroot/src/index.ts", "export const relRootValue: number = 99;\n");
  link("relroot/src/link.ts", "./index.ts");
  git("add", "relroot/src/link.ts");
  project("relroot/tsconfig.json", ["src/index.ts", "src/link.ts"], {
    noEmit: true,
    rootDir: "./src",
  });

  // Solution buildGraph with dash-prefixed project, absolute outputs, and symlinked outDir -> outside.
  solution("./-pkg", "./linked");
  project("-pkg/tsconfig.json", ["index.ts"], { composite: true, declaration: true, ...escaped });
  write("-pkg/index.ts", "export const answer: number = 42;\n");

  link("linked/dist", outside, "dir");
  git("add", "linked/dist");
  project("linked/tsconfig.json", ["index.ts"], {
    composite: true,
    outDir: "./dist",
    tsBuildInfoFile: "./dist/linked.tsbuildinfo",
  });
  write("linked/index.ts", "export const linkedValue: number = 1;\n");

  const { log } = run(0, "check");
  assert.doesNotMatch(log, /outside the compiler program/);
  assert.deepEqual(readdirSync(outside), []);
});

await test("buildGraph confines deep, dotdot, ENOTDIR, cyclic, backslash, and fanout symlink outputs", (t) => {
  const { scratch, git, json, link, project, run, write } = qualityCheckout(t);
  const outside = join(scratch, "outside");
  const outsideSub = join(outside, "sub");
  mkdirSync(outsideSub, { recursive: true });
  const refs = ["./deep", "./dotdot", "./cycle", "./fanout"];

  // 1) >32-segment symlink outDir.
  const deepSegments = Array.from({ length: 35 }, (_, i) => `s${String(i).padStart(2, "0")}`);
  link("deep/dist", outside, "dir");
  git("add", "deep/dist");
  project("deep/tsconfig.json", ["index.ts"], {
    composite: true,
    outDir: `./dist/${deepSegments.join("/")}`,
  });
  write("deep/index.ts", "export const deepValue: number = 1;\n");

  // 2) Symlink target with inner/.. where inner escapes must not lexically collapse before following inner.
  link("dotdot/inner", outsideSub, "dir");
  link("dotdot/out", "./inner/../escaped", "dir");
  git("add", "dotdot/inner", "dotdot/out");
  project("dotdot/tsconfig.json", ["index.ts"], { composite: true, outDir: "./out" });
  write("dotdot/index.ts", "export const dotdotValue: number = 2;\n");

  // 3) Symlink cycle (ELOOP) in outDir.
  link("cycle/dist", "./loop", "dir");
  link("cycle/loop", "./dist", "dir");
  git("add", "cycle/dist", "cycle/loop");
  project("cycle/tsconfig.json", ["index.ts"], { composite: true, outDir: "./dist" });
  write("cycle/index.ts", "export const cycled: number = 3;\n");

  // 4) Exponential non-cyclic symlink fanout hitting the hop bound without hanging.
  link("fanout/l0", ".", "dir");
  for (let i = 1; i <= 20; i += 1) {
    link(`fanout/l${i}`, `l${i - 1}/l${i - 1}`, "dir");
  }
  git("add", ...Array.from({ length: 21 }, (_, i) => `fanout/l${i}`));
  project("fanout/tsconfig.json", ["index.ts"], { composite: true, outDir: "./l20" });
  write("fanout/index.ts", "export const fanoutValue: number = 4;\n");

  // 5) POSIX literal backslash filename in symlink target stays one segment.
  if (process.platform !== "win32") {
    refs.push("./backslash");
    link("backslash/a\\b", outside, "dir");
    link("backslash/dist", "a\\b", "dir");
    git("add", "backslash/a\\b", "backslash/dist");
    project("backslash/tsconfig.json", ["index.ts"], { composite: true, outDir: "./dist" });
    write("backslash/index.ts", "export const backslashValue: number = 5;\n");
  }

  // 6) Regular-file dist (ENOTDIR) on root solution config does not crash canonicalPath.
  write("dist", "not a directory\n");
  json("tsconfig.json", {
    compilerOptions: { outDir: "./dist/sub" },
    files: [],
    references: refs.map((path) => ({ path })),
  });

  run(0, "check");
  assert.deepEqual(readdirSync(outside), ["sub"]);
  assert.deepEqual(readdirSync(outsideSub), []);
});

await test("buildGraph stages workspace, scoped, pnpm, gitignored, and outside-root symlinks", (t) => {
  const { cwd, scratch, git, json, link, project, solution, run, write } = qualityCheckout(t);
  const outside = join(scratch, "outside-pkg");
  mkdirSync(outside);
  writeFileSync(join(outside, "package.json"), '{"name":"outside-dep","types":"index.d.ts"}\n');
  writeFileSync(join(outside, "index.d.ts"), "export declare const outsideValue: number;\n");
  writeFileSync(join(outside, "shared-source.ts"), "export const externalSrc: number = 7;\n");

  write(".gitignore", "node_modules/\ngenerated/\n");
  write("generated/gen-pkg/package.json", '{"name":"gen-pkg","types":"index.d.ts"}\n');
  write("generated/gen-pkg/index.d.ts", "export declare const genValue: number;\n");
  write("generated/gen-helper.d.ts", "export declare const genHelper: number;\n");

  const composite = { composite: true, rootDir: ".", outDir: "build" };
  solution("./app");
  project("lib/tsconfig.json", ["index.ts"], composite);
  write("lib/package.json", '{"name":"ws-lib","types":"build/index.d.ts"}\n');
  write("lib/index.ts", "export const libValue: number = 1;\n");

  json("app/tsconfig.json", {
    compilerOptions: { ...strictCompilerOptions, ...composite },
    files: ["index.ts", "outside-src.ts", "gen-helper.d.ts"],
    references: [{ path: "../lib" }],
  });
  link("app/outside-src.ts", relative(join(cwd, "app"), join(outside, "shared-source.ts")));
  link("app/gen-helper.d.ts", "../generated/gen-helper.d.ts");
  git("add", "--force", "app/outside-src.ts", "app/gen-helper.d.ts");
  write(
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

  write("node_modules/@scope/dep/package.json", '{"name":"@scope/dep","types":"index.d.ts"}\n');
  write("node_modules/@scope/dep/index.d.ts", "export declare const scopedValue: number;\n");

  const pnpmPkg = "node_modules/.pnpm/peer-dep@1.0.0/node_modules/peer-dep";
  write(`${pnpmPkg}/package.json`, '{"name":"peer-dep","types":"index.d.ts"}\n');
  write(
    `${pnpmPkg}/index.d.ts`,
    'import { libValue } from "ws-lib";\nexport declare const peerValue: typeof libValue;\n',
  );
  link("node_modules/.pnpm/peer-dep@1.0.0/node_modules/ws-lib", "../../../../lib", "dir");
  link("node_modules/peer-dep", ".pnpm/peer-dep@1.0.0/node_modules/peer-dep", "dir");
  link("node_modules/ws-lib", "../lib", "dir");
  link("node_modules/gen-pkg", "../generated/gen-pkg", "dir");
  link("node_modules/outside-dep", relative(join(cwd, "node_modules"), outside), "dir");

  run(0, "check");
});

await test("buildGraph stages hoisted ancestor node_modules and preserves nonignored nested node_modules", (t) => {
  // 1) Hoisted ancestor node_modules in an intermediate directory with no tracked files.
  {
    const { project, solution, run, write } = qualityCheckout(t);
    write(".gitignore", "packages/node_modules/\n");
    solution("./packages/app");
    project("packages/app/tsconfig.json", ["src/index.ts"], {
      composite: true,
      rootDir: "src",
      outDir: "out",
    });
    write(
      "packages/app/src/index.ts",
      'import { hoisted } from "hoisted-dep";\nexport const value: number = hoisted;\n',
    );
    write(
      "packages/node_modules/hoisted-dep/package.json",
      '{"name":"hoisted-dep","types":"index.d.ts"}\n',
    );
    write(
      "packages/node_modules/hoisted-dep/index.d.ts",
      "export declare const hoisted: number;\n",
    );
    run(0, "check");
  }

  // 2) Nonignored nested node_modules survives staging without modifying the real checkout.
  {
    const { cwd, project, solution, run, write } = qualityCheckout(t);
    solution("./app");
    project("app/tsconfig.json", ["index.ts"], { composite: true, rootDir: ".", outDir: "build" });
    write("app/index.ts", "export const ok: number = 1;\n");
    write("node_modules/a/package.json", '{"name":"a","version":"1.0.0"}\n');
    write("node_modules/a/node_modules/b/package.json", '{"name":"b","version":"1.0.0"}\n');
    write("node_modules/a/node_modules/b/sentinel.txt", "keep\n");

    run(0, "check");
    const nestedDir = join(cwd, "node_modules/a/node_modules/b");
    assert.equal(lstatSync(nestedDir).isDirectory(), true);
    assert.equal(lstatSync(nestedDir).isSymbolicLink(), false);
    assert.equal(readFileSync(join(nestedDir, "sentinel.txt"), "utf8"), "keep\n");
  }
});

await test("failing buildGraph and broken configs report real errors without cascading noise", (t) => {
  const { cwd, project, solution, run, write } = qualityCheckout(t);
  solution("./pkg");
  project("pkg/tsconfig.json", ["index.ts"], { composite: true, outDir: "build" });
  write("pkg/index.ts", 'export const broken: number = "wrong";\n');

  const typeError = run(1, "check");
  assert.match(typeError.stderr, /TS2322/);
  assert.doesNotMatch(typeError.log, /outside the compiler program/);
  assert.doesNotMatch(typeError.stderr, /lib\.es\d+\.d\.ts/);

  rmSync(join(cwd, "pkg/tsconfig.json"));
  write("pkg/tsconfig.json", "{ broken json\n");
  write("pkg/index.ts", "export const ok: number = 1;\n");
  const brokenConfig = run(1, "check");
  assert.doesNotMatch(brokenConfig.stderr, /missing project roots/);
  assert.doesNotMatch(brokenConfig.stdout, /compiler graph:/);
});
