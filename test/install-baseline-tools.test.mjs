import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { baselineSandbox, pinnedToolVersions } from "./fixtures/install-baseline-tools.mjs";
import { blockingTool, interruptShell } from "./fixtures/shell-interrupt.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

const versions = pinnedToolVersions();

for (const [arch, archSlug, actionlintArch, withTy] of /** @type {const} */ ([
  ["x86_64", "x86_64", "amd64", true],
  ["amd64", "x86_64", "amd64", false],
  ["aarch64", "aarch64", "arm64", true],
  ["arm64", "aarch64", "arm64", false],
])) {
  await test(`installs verified ${arch} baseline tools${withTy ? " with ty" : ""} and wires runner outputs`, (t) => {
    const h = baselineSandbox(t, { arch });
    h.env["CDPATH"] = "/tmp";
    if (!withTy) {
      writeFileSync(h.githubEnv, "EXISTING=1\n");
      writeFileSync(h.githubPath, "/existing/bin\n");
    }

    const result = h.run(...(withTy ? ["--with-ty"] : []));
    assert.equal(result.status, 0, result.stderr);

    const downloads = h.downloads();
    const expectedPatterns = [
      new RegExp(`shellcheck-v[^/]+\\.linux\\.${archSlug}\\.tar\\.xz$`),
      new RegExp(`actionlint_[^/]+_linux_${actionlintArch}\\.tar\\.gz$`),
      new RegExp(`ruff-${archSlug}-unknown-linux-gnu\\.tar\\.gz$`),
      ...(withTy ? [new RegExp(`ty-${archSlug}-unknown-linux-gnu\\.tar\\.gz$`)] : []),
    ];
    assert.equal(downloads.length, expectedPatterns.length);
    for (const [index, pattern] of expectedPatterns.entries()) {
      assert.match(downloads[index] ?? "", pattern);
    }

    const binDir = h.toolBin();
    assert.equal(existsSync(join(binDir, "ty")), withTy);
    for (const tool of ["shellcheck", "actionlint", "ruff", ...(withTy ? ["ty"] : [])]) {
      assert.notEqual(statSync(join(binDir, tool)).mode & 0o111, 0);
    }
    assert.deepEqual(
      readdirSync(dirname(binDir)).filter((name) => name.includes(".tar.")),
      [],
    );

    const envPrefix = withTy ? "" : "EXISTING=1\n";
    const pathPrefix = withTy ? "" : "/existing/bin\n";
    assert.equal(
      readFileSync(h.githubEnv, "utf8"),
      `${envPrefix}${withTy ? `TY=${binDir}/ty\n` : ""}SHELLCHECK=${binDir}/shellcheck\nACTIONLINT=${binDir}/actionlint\nRUFF=${binDir}/ruff\n`,
    );
    assert.equal(readFileSync(h.githubPath, "utf8"), `${pathPrefix}${binDir}\n`);
  });
}

await test("reuses exact PATH binaries without downloading archives", (t) => {
  const h = baselineSandbox(t);
  writeTool(
    h.bin,
    "shellcheck",
    `printf '%s\\n' 'ShellCheck' 'version: ${versions.shellcheck}' 'license: GPL'`,
  );
  writeTool(h.bin, "actionlint", `printf '%s\\n' '${versions.actionlint}' 'runner image'`);
  writeTool(h.bin, "ruff", `printf '%s\\n' 'ruff ${versions.ruff} (commit)'`);

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.downloads(), []);
  const binDir = h.toolBin();
  for (const tool of ["shellcheck", "actionlint", "ruff"]) {
    assert.equal(readlinkSync(join(binDir, tool)), join(h.bin, tool));
  }
});

await test("downloads tools whose PATH versions mismatch or fail probes while reusing exact matches", (t) => {
  const h = baselineSandbox(t);
  writeTool(h.bin, "shellcheck", `printf '%s\\n' 'version: ${versions.shellcheck}-rc.1'`);
  writeTool(h.bin, "actionlint", `printf '%s\\n' '${versions.actionlint}'; exit 1`);
  writeTool(h.bin, "ruff", `printf '%s\\n' 'ruff ${versions.ruff}'`);

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  const downloads = h.downloads();
  assert.equal(downloads.length, 2);
  assert.match(downloads[0] ?? "", /shellcheck/);
  assert.match(downloads[1] ?? "", /actionlint/);
  assert.equal(readlinkSync(join(h.toolBin(), "ruff")), join(h.bin, "ruff"));
});

for (const [label, options, pattern] of /** @type {const} */ ([
  ["non-Linux hosts", { os: "Darwin" }, /requires Linux.*Darwin/],
  ["unsupported architectures", { arch: "riscv64" }, /Unsupported Linux architecture: riscv64/],
])) {
  await test(`rejects ${label} without downloading tools`, (t) => {
    const h = baselineSandbox(t, options);
    const result = h.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.deepEqual(h.downloads(), []);
    assert.deepEqual(readdirSync(h.runnerTemp), []);
  });
}

await test("validates runner environment paths upfront before creating staging directories", (t) => {
  const scratch = mkdtempDisposableSync(join(tmpdir(), "pi-baseline-invalid-"));
  const regularFile = join(scratch.path, "file");
  const existingDir = join(scratch.path, "dir");
  const newlineDir = join(scratch.path, "line1\nline2");
  const readOnlyFile = join(scratch.path, "ro-file");
  const readOnlyDir = join(scratch.path, "ro-dir");
  writeFileSync(regularFile, "x");
  mkdirSync(existingDir);
  mkdirSync(newlineDir);
  writeFileSync(readOnlyFile, "");
  chmodSync(readOnlyFile, 0o444);
  mkdirSync(readOnlyDir);
  chmodSync(readOnlyDir, 0o555);
  t.after(() => {
    chmodSync(readOnlyDir, 0o755);
    chmodSync(readOnlyFile, 0o644);
    scratch.remove();
  });

  const nonRoot = typeof process.getuid === "function" ? process.getuid() !== 0 : true;
  /** @type {Array<readonly [string, "RUNNER_TEMP" | "GITHUB_ENV" | "GITHUB_PATH", string | undefined]>} */
  const cases = [
    ["unset RUNNER_TEMP", "RUNNER_TEMP", undefined],
    ["relative RUNNER_TEMP", "RUNNER_TEMP", "relative/temp"],
    ["file RUNNER_TEMP", "RUNNER_TEMP", regularFile],
    ["newline RUNNER_TEMP", "RUNNER_TEMP", newlineDir],
    ["relative GITHUB_ENV", "GITHUB_ENV", "env"],
    ["directory GITHUB_ENV", "GITHUB_ENV", existingDir],
    ["missing parent GITHUB_ENV", "GITHUB_ENV", join(scratch.path, "missing/env")],
    ["newline GITHUB_ENV", "GITHUB_ENV", join(scratch.path, "env\nline2")],
    ["unset GITHUB_PATH", "GITHUB_PATH", undefined],
    ["directory GITHUB_PATH", "GITHUB_PATH", existingDir],
  ];
  if (nonRoot) {
    cases.push(
      ["read-only file GITHUB_ENV", "GITHUB_ENV", readOnlyFile],
      ["read-only parent GITHUB_ENV", "GITHUB_ENV", join(readOnlyDir, "env")],
    );
  }

  for (const [label, key, value] of cases) {
    const h = baselineSandbox(t);
    if (value === undefined) {
      delete h.env[key];
    } else {
      h.env[key] = value;
    }
    const result = h.run();
    assert.equal(result.status, 1, label);
    assert.ok(result.stderr.includes(key), label);
    assert.deepEqual(h.downloads(), [], label);
    assert.deepEqual(readdirSync(h.runnerTemp), [], label);
  }
});

for (const [failure, status, pattern] of /** @type {const} */ ([
  ["download", 22, /curl: download failed/],
  ["checksum", 1, /actionlint\.tar\.gz: FAILED/],
  ["extract", 2, /tar: corrupt archive/],
])) {
  await test(`cleans staging and preserves runner outputs on ${failure} failure`, (t) => {
    const h = baselineSandbox(t, { failure });
    writeFileSync(h.githubEnv, "EXISTING=1\n");
    writeFileSync(h.githubPath, "/existing/bin\n");
    const result = h.run();
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stderr, pattern);
    assert.deepEqual(readdirSync(h.runnerTemp), []);
    assert.equal(readFileSync(h.githubEnv, "utf8"), "EXISTING=1\n");
    assert.equal(readFileSync(h.githubPath, "utf8"), "/existing/bin\n");
  });
}

await test(
  "reaps in-flight download and cleans staging on cancellation",
  { timeout: 10_000 },
  async (t) => {
    const h = baselineSandbox(t);
    writeTool(h.bin, "curl", blockingTool);
    await interruptShell(t, h.spawnRun(), "SIGTERM", 143);
    assert.deepEqual(readdirSync(h.runnerTemp), []);
    assert.equal(existsSync(h.githubEnv), false);
    assert.equal(existsSync(h.githubPath), false);
  },
);
