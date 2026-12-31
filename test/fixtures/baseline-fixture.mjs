import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const baselineScript = fileURLToPath(
  new URL("../../scripts/check-baseline.mjs", import.meta.url),
);
export const baselineWorkflowPath = new URL(
  "../../.github/workflows/baseline.yml",
  import.meta.url,
);
export const baselineLink = "https://fitchhub.com/standards/agent-baseline.md";
export const recordFile = ".fitchhub/standards-record.json";

const baselineStandard = {
  slug: "agent-baseline",
  version: "v1.9",
  url: "https://fitchhub.com/standards/agent-baseline/v1.9.md",
};

export const baseWaiver = {
  id: "test-waiver",
  rule: "oxlint-oxfmt/skip-lib-check",
  scope: "AGENTS.md",
  reason: "Exercise the baseline waiver gate.",
  compensatingCheck: "Run the fixture checks.",
  approvedBy: "fixture",
  approvedAt: "2026-12-30",
  expiresOn: "9999-12-31",
  removalCommand: "exit 1",
};

/** @param {readonly Record<string, unknown>[]} waivers @returns {string} */
export const standardsRecord = (waivers) =>
  JSON.stringify({ standards: [baselineStandard], waivers, sizeOverrides: [] });

export const strictCompilerOptions = {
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

const scrubbedEnvKeys = [
  "SHELLCHECK",
  "SHELLCHECK_OPTS",
  "ACTIONLINT",
  "RUFF",
  "NODE_OPTIONS",
  "CARGO_BUILD_WARNINGS",
  "FORCE_COLOR",
  "NO_COLOR",
];

/** @param {NodeJS.ProcessEnv} [overrides] @returns {NodeJS.ProcessEnv} */
export function hermeticEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of scrubbedEnvKeys) {
    delete env[key];
  }
  return { ...env, ...overrides };
}

/** @param {import("node:test").TestContext} t */
export function baselineCheckout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "baseline-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  /** @type {Set<string>} */
  const pending = new Set();

  /** @param {string} path @param {string} content */
  function track(path, content) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
    pending.add(path);
  }
  track(recordFile, standardsRecord([]));

  function stage() {
    if (pending.size > 0) {
      execFileSync("git", ["add", "--force", "--", ...pending], { cwd });
      pending.clear();
    }
  }

  /** @param {number} expected @param {NodeJS.ProcessEnv} [env] @param {readonly string[]} [args] @returns {string} */
  function run(expected, env = {}, args = []) {
    stage();
    const result = spawnSync(process.execPath, [baselineScript, ...args], {
      cwd,
      env: hermeticEnv(env),
      encoding: "utf8",
    });
    const log = result.stdout + result.stderr;
    assert.equal(result.status, expected, log);
    return log;
  }

  return { cwd, track, stage, run };
}
