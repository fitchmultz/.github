import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const hasToolchain =
  existsSync(join(repoRoot, "node_modules/oxlint/bin/oxlint")) &&
  existsSync(join(repoRoot, "node_modules/oxfmt/bin/oxfmt")) &&
  existsSync(join(repoRoot, "node_modules/typescript/bin/tsc"));

/** @param {import("node:test").TestContext} t */
function qualityFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-quality-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const entry of [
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
  return { originalCommon, runQuality, observerPath };
}

await test(
  "strict quality gate rejects @ts-* suppression comments and disable directives in checked .mjs files",
  { skip: !hasToolchain && "Requires npm ci devDependencies" },
  (t) => {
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

    for (const { name, content } of rejected) {
      const result = runQuality(content);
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
