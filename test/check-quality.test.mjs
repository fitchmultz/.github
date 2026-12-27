import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readObject, readRecord, spawnCapture, writeJson } from "../scripts/common.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const hasToolchain =
  existsSync(join(repoRoot, "node_modules/oxlint/bin/oxlint")) &&
  existsSync(join(repoRoot, "node_modules/oxfmt/bin/oxfmt")) &&
  existsSync(join(repoRoot, "node_modules/typescript/bin/tsc"));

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
  /** @param {string} content */
  const runQuality = (content) => {
    writeFileSync(commonPath, content);
    return spawnSync(process.execPath, ["scripts/check-quality.mjs"], {
      cwd: root,
      encoding: "utf8",
    });
  };
  /** @param {string} path @param {Record<string, unknown>} project */
  const writeProject = (path, project) => {
    writeJson(path, project);
    execFileSync(process.execPath, [join(root, "node_modules/oxfmt/bin/oxfmt"), "--write", path], {
      cwd: root,
    });
  };
  return { root, git, originalCommon, runQuality, observerPath, writeProject };
}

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
  "quality rejects explicit strict-family overrides even with strict enabled",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, originalCommon, runQuality, writeProject } = qualityFixture(t);
    const config = join(root, "tsconfig.json");
    const project = readObject(config);
    const options = readRecord(project.compilerOptions);
    options.strictFunctionTypes = false;
    options.strictBindCallApply = false;
    options.strictBuiltinIteratorReturn = false;
    writeProject(config, project);
    const result = runQuality(originalCommon);
    assert.equal(result.status, 1, result.stdout);
    assert.doesNotMatch(result.stdout, /: exit [^0]/);
    assert.match(
      result.stdout,
      /^\.\/tsconfig\.json: .*strictFunctionTypes.*strictBindCallApply.*strictBuiltinIteratorReturn/m,
    );
    assert.match(
      result.stdout,
      /^scripts\/observer\/tsconfig\.json: .*strictFunctionTypes.*strictBindCallApply.*strictBuiltinIteratorReturn/m,
    );
  },
);

await test(
  "quality follows the Git working tree, including staged and new files",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
    const { root, git, originalCommon, runQuality } = qualityFixture(t);
    writeFileSync(join(root, "docs/.gitignore"), "scratch.json\nscratch.mjs\n");
    writeFileSync(join(root, "docs/scratch.json"), '{"unformatted":true}\n');
    writeFileSync(join(root, "docs/scratch.mjs"), "export const n = missingName;\n");
    const removed = join(root, "scripts/deleted.mjs");
    writeFileSync(removed, "throw new Error();\n");
    git("add", "scripts/deleted.mjs");
    rmSync(removed);
    const clean = runQuality(originalCommon);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);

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
  "only dedicated negative type tests can explain an expected error",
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
    assert.equal(rejected.stdout.match(/repo-policy.*ban-ts-comment/g)?.length, 4, rejected.stdout);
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
    assert.match(observer.stdout, /repo-policy.*ban-ts-comment/, observer.stdout);
  },
);
