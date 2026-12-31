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
import { baselineSandbox } from "./fixtures/install-baseline-tools.mjs";
import { blockingTool, interruptShell } from "./fixtures/shell-interrupt.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

const versions = Object.freeze({
  shellcheck: "0.12.0",
  actionlint: "1.7.12",
  ruff: "0.17.8",
  ty: "1.5.0",
});

/** @param {"x86_64" | "aarch64"} arch */
function expectedAssets(arch) {
  const shas =
    arch === "x86_64"
      ? {
          shellcheck: "28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754",
          actionlint: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
          ruff: "eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5",
          ty: "de0fbbcdecc1de7c6afc6f27719e342786113836ee1dc493c998b5a311e95e2e",
        }
      : {
          shellcheck: "ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491",
          actionlint: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
          ruff: "331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19",
          ty: "c36bc9968dcc9dd8788bd220eef0b3d988e9e160cb4326ef43fb2796466eddd2",
        };
  const actionlintArch = arch === "x86_64" ? "amd64" : "arm64";
  return {
    shellcheck: `https://github.com/koalaman/shellcheck/releases/download/v${versions.shellcheck}/shellcheck-v${versions.shellcheck}.linux.${arch}.tar.xz ${shas.shellcheck} shellcheck-v${versions.shellcheck}/shellcheck`,
    actionlint: `https://github.com/rhysd/actionlint/releases/download/v${versions.actionlint}/actionlint_${versions.actionlint}_linux_${actionlintArch}.tar.gz ${shas.actionlint} actionlint`,
    ruff: `https://github.com/astral-sh/ruff/releases/download/${versions.ruff}/ruff-${arch}-unknown-linux-gnu.tar.gz ${shas.ruff} ruff-${arch}-unknown-linux-gnu/ruff`,
    ty: `https://github.com/astral-sh/ty/releases/download/${versions.ty}/ty-${arch}-unknown-linux-gnu.tar.gz ${shas.ty} ty-${arch}-unknown-linux-gnu/ty`,
  };
}

for (const [arch, family, withTy] of /** @type {const} */ ([
  ["x86_64", "x86_64", true],
  ["amd64", "x86_64", false],
  ["aarch64", "aarch64", true],
  ["arm64", "aarch64", false],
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

    const expected = expectedAssets(family);
    /** @type {readonly (keyof typeof expected)[]} */
    const tools = withTy
      ? ["shellcheck", "actionlint", "ruff", "ty"]
      : ["shellcheck", "actionlint", "ruff"];
    assert.equal(h.downloads().length, tools.length);

    const binDir = h.toolBin();
    assert.equal(existsSync(join(binDir, "ty")), withTy);
    for (const tool of tools) {
      const installed = join(binDir, tool);
      assert.notEqual(statSync(installed).mode & 0o111, 0);
      assert.equal(readFileSync(installed, "utf8"), `${expected[tool]}\n`);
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
  assert.equal(h.downloads().length, 2);
  const expected = expectedAssets("x86_64");
  const binDir = h.toolBin();
  assert.equal(readFileSync(join(binDir, "shellcheck"), "utf8"), `${expected.shellcheck}\n`);
  assert.equal(readFileSync(join(binDir, "actionlint"), "utf8"), `${expected.actionlint}\n`);
  assert.equal(readlinkSync(join(binDir, "ruff")), join(h.bin, "ruff"));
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
