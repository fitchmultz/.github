import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { createForkFixture, runPackFork, withDeclaration } from "./fixtures/pack-fork.mjs";

const escapingDeclarations = [
  {
    kind: "re-export in a bracketed filename",
    file: "dist/nested/[id].d.ts",
    declaration: "export type { Telemetry }\nfrom\n'../../../telemetry/dist/types.js';",
    specifier: "../../../telemetry/dist/types.js",
  },
  {
    kind: "side-effect import in an arbitrary-extension declaration",
    file: "dist/side-effect.d.css.ts",
    declaration: 'import\n"../../telemetry/dist/index.js";',
    specifier: "../../telemetry/dist/index.js",
  },
  {
    kind: "source-phase import",
    file: "dist/source.d.mts",
    declaration: 'import source binary from "../../other/module.wasm";\nexport { binary };',
    specifier: "../../other/module.wasm",
  },
  {
    kind: "type import in a CommonJS declaration",
    file: "dist/consumer.d.cts",
    declaration: 'import type { Value } from "../../other/src/index.ts";\nexport { Value };',
    specifier: "../../other/src/index.ts",
  },
  {
    kind: "import assignment at package root",
    file: "types.d.ts",
    declaration:
      'import \\u0074elemetry = require("../telemetry/dist");\nexport { \\u0074elemetry };',
    specifier: "../telemetry/dist",
  },
  {
    kind: "module augmentation",
    file: "dist/augmentation.d.ts",
    declaration:
      'export {};\ndeclare module "../../telemetry/dist" { interface Telemetry { extra: string } }',
    specifier: "../../telemetry/dist",
  },
  {
    kind: "escaped import type in a template interpolation (.d.mts)",
    file: "dist/template.d.mts",
    declaration: 'export type Trace = `prefix-${import("\\x2e\\x2e/../telemetry/dist").Token}`;',
    specifier: "../../telemetry/dist",
  },
  {
    kind: "commented import type normalizing to the parent directory",
    file: "dist/parent.d.ts",
    declaration: 'export type Parent = import /* generated */ ("../..").Parent;',
    specifier: "../..",
  },
  {
    kind: "triple-slash file reference",
    file: "dist/reference.d.ts",
    declaration:
      '#!/usr/bin/env node\n/// <reference path="../../telemetry/dist/index.d.ts" preserve="true" />',
    specifier: "../../telemetry/dist/index.d.ts",
  },
  {
    kind: "triple-slash type reference",
    file: "types.d.ts",
    declaration: '/// <reference types="../other.d.ts" />',
    specifier: "../other.d.ts",
  },
  {
    kind: "POSIX absolute triple-slash file reference",
    file: "dist/absolute-reference.d.ts",
    declaration: '/// <reference path="/etc/hosts" />',
    specifier: "/etc/hosts",
  },
  {
    kind: "UNC triple-slash type reference",
    file: "dist/unc-types.d.ts",
    declaration: '/// <reference types="//server/share/types.d.ts" />',
    specifier: "//server/share/types.d.ts",
  },
  {
    kind: "Windows drive triple-slash file reference",
    file: "dist/win-reference.d.ts",
    declaration: '/// <reference path="C:\\secret\\types.d.ts" />',
    specifier: "C:\\secret\\types.d.ts",
  },
];

await test("rejects escaping declaration specifiers across syntax, directive, and path classes", async (t) => {
  const { root, publicDir, env, ref } = createForkFixture(t);

  for (const [index, { kind, file, declaration, specifier }] of escapingDeclarations.entries()) {
    await t.test(`rejects ${kind}`, () => {
      const corruptOutput = `corrupt-${index}`;
      withDeclaration(publicDir, file, declaration, () => {
        const result = runPackFork(["fork", corruptOutput, ref], { cwd: root, env });
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Declaration specifier escapes package/);
        assert.ok(result.stderr.includes(`${codingAgent}/${file}`));
        assert.ok(result.stderr.includes(specifier));
        assert.equal(existsSync(join(root, corruptOutput)), false);
      });
    });
  }
});
