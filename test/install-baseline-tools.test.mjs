import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { drainStream, writeTool } from "./shell-test-helpers.mjs";

const script = fileURLToPath(new URL("../scripts/install-baseline-tools.sh", import.meta.url));

/** @type {Record<"x86_64" | "aarch64", readonly { archive: string, url: string, sha: string, member: string }[]>} */
const expectedDownloads = {
  x86_64: [
    {
      archive: "shellcheck.tar.xz",
      url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.x86_64.tar.xz",
      sha: "28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754",
      member: "shellcheck-v0.12.0/shellcheck",
    },
    {
      archive: "actionlint.tar.gz",
      url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_amd64.tar.gz",
      sha: "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
      member: "actionlint",
    },
    {
      archive: "ruff.tar.gz",
      url: "https://github.com/astral-sh/ruff/releases/download/0.17.8/ruff-x86_64-unknown-linux-gnu.tar.gz",
      sha: "eb8f0373b712c82e328f85665d1db98ca3442c7e3a7bf6ba64bc9cbaaf94d5d5",
      member: "ruff-x86_64-unknown-linux-gnu/ruff",
    },
  ],
  aarch64: [
    {
      archive: "shellcheck.tar.xz",
      url: "https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.aarch64.tar.xz",
      sha: "ce1d8583a588c1065afc6808ee2d80746d463228323281e625300b3c5df35491",
      member: "shellcheck-v0.12.0/shellcheck",
    },
    {
      archive: "actionlint.tar.gz",
      url: "https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_arm64.tar.gz",
      sha: "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6",
      member: "actionlint",
    },
    {
      archive: "ruff.tar.gz",
      url: "https://github.com/astral-sh/ruff/releases/download/0.17.8/ruff-aarch64-unknown-linux-gnu.tar.gz",
      sha: "331d7d3e4a1c2f2faf54336f796c5b77f31befd57fab370b9eeec02b29c46e19",
      member: "ruff-aarch64-unknown-linux-gnu/ruff",
    },
  ],
};

const tyChecksums = {
  x86_64: "de0fbbcdecc1de7c6afc6f27719e342786113836ee1dc493c998b5a311e95e2e",
  aarch64: "c36bc9968dcc9dd8788bd220eef0b3d988e9e160cb4326ef43fb2796466eddd2",
};

/** @param {string} file */
function readArgvLog(file) {
  if (!existsSync(file)) {
    return [];
  }
  const content = readFileSync(file, "utf8");
  if (content === "") {
    return [];
  }
  return content
    .trimEnd()
    .split("\n")
    .map((line) => line.split("\t"));
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   os?: string,
 *   arch?: string,
 *   failShaArchive?: string,
 *   blockCurl?: boolean,
 *   envOverrides?: Record<string, string | undefined>,
 *   createOutputFiles?: boolean,
 * }} [options]
 */
function harness(
  t,
  {
    os = "Linux",
    arch = "x86_64",
    failShaArchive = "",
    blockCurl = false,
    envOverrides = {},
    createOutputFiles = true,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-baseline-tools-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const runnerTemp = join(root, "runner-temp");
  const githubEnv = join(root, "github-env");
  const githubPath = join(root, "github-path");
  const unameLog = join(root, "uname.log");
  const curlLog = join(root, "curl.log");
  const shaLog = join(root, "sha256sum.log");
  const tarLog = join(root, "tar.log");
  const curlReadyFile = join(root, "curl.pid");

  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  if (createOutputFiles) {
    writeFileSync(githubEnv, "");
    writeFileSync(githubPath, "");
  }

  for (const tool of ["shellcheck", "actionlint", "ruff", "ty"]) {
    writeTool(bin, tool, "exit 1");
  }
  writeTool(
    bin,
    "uname",
    `printf '%s\\n' "$*" >> "${unameLog}"
case "$*" in
  -s) printf '%s\\n' "${os}" ;;
  -m) printf '%s\\n' "${arch}" ;;
  *) exit 99 ;;
esac`,
  );

  if (blockCurl) {
    writeTool(
      bin,
      "curl",
      `printf '%s\\n' "$$" > "${curlReadyFile}.tmp"
mv -f "${curlReadyFile}.tmp" "${curlReadyFile}"
exec sleep 60`,
    );
  } else {
    writeTool(
      bin,
      "curl",
      `IFS=$'\\t'
printf '%s\\n' "$*" >> "${curlLog}"
out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out="$2"
    shift 2
  else
    shift
  fi
done
[ -n "$out" ]
printf 'archive:%s\\n' "$out" > "$out"`,
    );
  }

  writeTool(
    bin,
    "sha256sum",
    `[ "$#" -eq 2 ] && [ "$1" = "-c" ] && [ "$2" = "-" ]
line="$(cat)"
printf '%s\\n' "$line" >> "${shaLog}"
archive="\${line##*  }"
[ -f "$archive" ]
if [ -n "${failShaArchive}" ] && [ "$archive" = "${failShaArchive}" ]; then
  printf 'sha256sum: %s: FAILED\\n' "$archive" >&2
  exit 1
fi`,
  );

  writeTool(
    bin,
    "tar",
    `IFS=$'\\t'
printf '%s\\n' "$*" >> "${tarLog}"
member="\${@: -1}"
mkdir -p "$(dirname -- "$member")"
printf '#!/usr/bin/env bash\\necho %s\\n' "$member" > "$member"
chmod 0755 "$member"`,
  );

  /** @type {Record<string, string>} */
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    RUNNER_TEMP: runnerTemp,
    GITHUB_ENV: githubEnv,
    GITHUB_PATH: githubPath,
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }

  return {
    root,
    bin,
    runnerTemp,
    githubEnv,
    githubPath,
    curlReadyFile,
    env,
    /** @param {...string} args */
    run: (...args) => spawnSync("bash", [script, ...args], { encoding: "utf8", env, cwd: root }),
    spawnRun: () => spawn("bash", [script], { env, cwd: root, stdio: "pipe" }),
    unameCalls: () =>
      existsSync(unameLog) ? readFileSync(unameLog, "utf8").trim().split("\n") : [],
    curlCalls: () => readArgvLog(curlLog),
    shaLines: () => (existsSync(shaLog) ? readFileSync(shaLog, "utf8").trim().split("\n") : []),
    tarCalls: () => readArgvLog(tarLog),
  };
}

for (const [arch, family, withTy] of /** @type {const} */ ([
  ["x86_64", "x86_64", true],
  ["amd64", "x86_64", false],
  ["aarch64", "aarch64", true],
  ["arm64", "aarch64", false],
])) {
  await test(`installs pinned binaries with hardened curl/tar args and registers env/path for ${arch}`, (t) => {
    const h = harness(t, {
      arch,
      createOutputFiles: false,
      envOverrides: { CDPATH: "/tmp" },
    });
    const result = h.run(...(withTy ? ["--with-ty"] : []));
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(h.unameCalls(), ["-s", "-m"]);

    const expected = [...expectedDownloads[family]];
    if (withTy) {
      const target = `${family}-unknown-linux-gnu`;
      expected.push({
        archive: "ty.tar.gz",
        url: `https://github.com/astral-sh/ty/releases/download/1.5.0/ty-${target}.tar.gz`,
        sha: tyChecksums[family],
        member: `ty-${target}/ty`,
      });
    }
    assert.deepEqual(
      h.curlCalls(),
      expected.map(({ archive, url }) => [
        "-fsSL",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--tlsv1.2",
        "--connect-timeout",
        "30",
        "--max-time",
        "120",
        "--retry",
        "3",
        "--retry-delay",
        "2",
        "-o",
        archive,
        "--",
        url,
      ]),
    );
    assert.deepEqual(
      h.shaLines(),
      expected.map(({ archive, sha }) => `${sha}  ${archive}`),
    );
    assert.deepEqual(
      h.tarCalls(),
      expected.map(({ archive, member }) => ["-xf", archive, "--no-same-owner", "--", member]),
    );

    const dirs = readdirSync(h.runnerTemp);
    assert.equal(dirs.length, 1);
    const installDirName = dirs[0];
    assert.ok(installDirName !== undefined);
    assert.match(installDirName, /^baseline\./);
    const installDir = join(h.runnerTemp, installDirName);
    const binDir = join(installDir, "bin");

    assert.equal(existsSync(join(binDir, "ty")), withTy);
    for (const tool of ["shellcheck", "actionlint", "ruff", ...(withTy ? ["ty"] : [])]) {
      const toolPath = join(binDir, tool);
      assert.equal(existsSync(toolPath), true);
      assert.notEqual(statSync(toolPath).mode & 0o111, 0);
    }
    for (const { archive } of expected) {
      assert.equal(existsSync(join(installDir, archive)), false);
    }

    assert.equal(
      readFileSync(h.githubEnv, "utf8"),
      `${withTy ? `TY=${binDir}/ty\n` : ""}SHELLCHECK=${binDir}/shellcheck\nACTIONLINT=${binDir}/actionlint\nRUFF=${binDir}/ruff\n`,
    );
    assert.equal(readFileSync(h.githubPath, "utf8"), `${binDir}\n`);
  });
}

await test("reuses all exact PATH binaries without downloading or unpacking archives", (t) => {
  const h = harness(t);
  writeTool(
    h.bin,
    "shellcheck",
    "printf '%s\\n' 'ShellCheck - shell script analysis tool' 'version: 0.12.0' 'license: GNU GPL'",
  );
  writeTool(h.bin, "actionlint", "printf '%s\\n' '1.7.12' 'installed by the runner image'");
  writeTool(h.bin, "ruff", "printf '%s\\n' 'ruff 0.17.8 (82aef1 2026-12-01)'");

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.curlCalls(), []);
  assert.deepEqual(h.shaLines(), []);
  assert.deepEqual(h.tarCalls(), []);
  const bin = readFileSync(h.githubPath, "utf8").trimEnd();
  assert.equal(
    readFileSync(h.githubEnv, "utf8"),
    `SHELLCHECK=${bin}/shellcheck\nACTIONLINT=${bin}/actionlint\nRUFF=${bin}/ruff\n`,
  );
  for (const tool of ["shellcheck", "actionlint", "ruff"]) {
    assert.equal(readlinkSync(join(bin, tool)), join(h.bin, tool));
  }
});

await test("downloads and verifies only tools whose PATH probes fail or do not match the exact pin", (t) => {
  const h = harness(t);
  writeTool(h.bin, "shellcheck", "printf '%s\\n' 'version: 0.12.0-rc.1'");
  writeTool(h.bin, "actionlint", "printf '%s\\n' '1.7.12'; exit 1");
  writeTool(h.bin, "ruff", "printf '%s\\n' 'ruff 0.17.8'");

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  const expected = expectedDownloads.x86_64.slice(0, 2);
  assert.deepEqual(
    h.curlCalls().map((args) => args.at(-1)),
    expected.map(({ url }) => url),
  );
  assert.deepEqual(
    h.shaLines(),
    expected.map(({ archive, sha }) => `${sha}  ${archive}`),
  );
  assert.equal(
    readlinkSync(join(readFileSync(h.githubPath, "utf8").trimEnd(), "ruff")),
    join(h.root, "bin", "ruff"),
  );
});

await test("rejects non-Linux hosts before checking architecture or downloading tools", (t) => {
  const h = harness(t, { os: "Darwin" });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /requires Linux.*Darwin/);
  assert.deepEqual(h.unameCalls(), ["-s"]);
  assert.deepEqual(h.curlCalls(), []);
  assert.deepEqual(readdirSync(h.runnerTemp), []);
});

await test("fails fast on unsupported Linux architecture without downloading tools", (t) => {
  const h = harness(t, { arch: "riscv64" });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.equal(result.stderr, "Unsupported Linux architecture: riscv64\n");
  assert.deepEqual(h.unameCalls(), ["-s", "-m"]);
  assert.deepEqual(h.curlCalls(), []);
  assert.deepEqual(readdirSync(h.runnerTemp), []);
});

await test("validates RUNNER_TEMP, GITHUB_ENV, and GITHUB_PATH upfront before mktemp or downloads", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "pi-baseline-invalid-"));
  const regularFile = join(scratch, "not-a-dir");
  writeFileSync(regularFile, "x");
  const newlineDir = join(scratch, "line1\nline2");
  mkdirSync(newlineDir, { recursive: true });
  const existingDir = join(scratch, "dir");
  mkdirSync(existingDir, { recursive: true });
  const readOnlyFile = join(scratch, "readonly-file");
  writeFileSync(readOnlyFile, "");
  chmodSync(readOnlyFile, 0o444);
  const readOnlyDir = join(scratch, "readonly-dir");
  mkdirSync(readOnlyDir, { recursive: true });
  chmodSync(readOnlyDir, 0o555);
  t.after(() => {
    chmodSync(readOnlyDir, 0o755);
    chmodSync(readOnlyFile, 0o644);
    rmSync(scratch, { recursive: true, force: true });
  });

  const nonRoot = typeof process.getuid === "function" ? process.getuid() !== 0 : true;
  /** @type {Array<{ label: string, envOverrides: Record<string, string | undefined>, stderr: RegExp }>} */
  const cases = [
    { label: "unset RUNNER_TEMP", envOverrides: { RUNNER_TEMP: undefined }, stderr: /RUNNER_TEMP/ },
    { label: "empty RUNNER_TEMP", envOverrides: { RUNNER_TEMP: "" }, stderr: /RUNNER_TEMP/ },
    {
      label: "relative RUNNER_TEMP",
      envOverrides: { RUNNER_TEMP: "relative/temp" },
      stderr: /RUNNER_TEMP/,
    },
    {
      label: "missing RUNNER_TEMP",
      envOverrides: { RUNNER_TEMP: join(scratch, "missing") },
      stderr: /RUNNER_TEMP/,
    },
    {
      label: "file RUNNER_TEMP",
      envOverrides: { RUNNER_TEMP: regularFile },
      stderr: /RUNNER_TEMP/,
    },
    {
      label: "newline RUNNER_TEMP",
      envOverrides: { RUNNER_TEMP: newlineDir },
      stderr: /RUNNER_TEMP/,
    },
    { label: "unset GITHUB_ENV", envOverrides: { GITHUB_ENV: undefined }, stderr: /GITHUB_ENV/ },
    { label: "empty GITHUB_ENV", envOverrides: { GITHUB_ENV: "" }, stderr: /GITHUB_ENV/ },
    { label: "relative GITHUB_ENV", envOverrides: { GITHUB_ENV: "env" }, stderr: /GITHUB_ENV/ },
    {
      label: "directory GITHUB_ENV",
      envOverrides: { GITHUB_ENV: existingDir },
      stderr: /GITHUB_ENV/,
    },
    {
      label: "missing parent GITHUB_ENV",
      envOverrides: { GITHUB_ENV: join(scratch, "no-parent/env") },
      stderr: /GITHUB_ENV/,
    },
    {
      label: "newline GITHUB_ENV",
      envOverrides: { GITHUB_ENV: join(scratch, "env\nline2") },
      stderr: /GITHUB_ENV/,
    },
    { label: "unset GITHUB_PATH", envOverrides: { GITHUB_PATH: undefined }, stderr: /GITHUB_PATH/ },
    { label: "empty GITHUB_PATH", envOverrides: { GITHUB_PATH: "" }, stderr: /GITHUB_PATH/ },
    { label: "relative GITHUB_PATH", envOverrides: { GITHUB_PATH: "path" }, stderr: /GITHUB_PATH/ },
    {
      label: "directory GITHUB_PATH",
      envOverrides: { GITHUB_PATH: existingDir },
      stderr: /GITHUB_PATH/,
    },
    {
      label: "missing parent GITHUB_PATH",
      envOverrides: { GITHUB_PATH: join(scratch, "no-parent/path") },
      stderr: /GITHUB_PATH/,
    },
    {
      label: "newline GITHUB_PATH",
      envOverrides: { GITHUB_PATH: join(scratch, "path\nline2") },
      stderr: /GITHUB_PATH/,
    },
    ...(nonRoot
      ? [
          {
            label: "read-only file GITHUB_ENV",
            envOverrides: { GITHUB_ENV: readOnlyFile },
            stderr: /GITHUB_ENV/,
          },
          {
            label: "read-only parent GITHUB_ENV",
            envOverrides: { GITHUB_ENV: join(readOnlyDir, "env") },
            stderr: /GITHUB_ENV/,
          },
          {
            label: "read-only file GITHUB_PATH",
            envOverrides: { GITHUB_PATH: readOnlyFile },
            stderr: /GITHUB_PATH/,
          },
          {
            label: "read-only parent GITHUB_PATH",
            envOverrides: { GITHUB_PATH: join(readOnlyDir, "path") },
            stderr: /GITHUB_PATH/,
          },
        ]
      : []),
  ];

  for (const item of cases) {
    const h = harness(t, { envOverrides: item.envOverrides });
    const result = h.run();
    assert.equal(result.status, 1, `${item.label}: expected exit 1, stderr=${result.stderr}`);
    assert.match(result.stderr, item.stderr, item.label);
    assert.deepEqual(h.curlCalls(), [], item.label);
    assert.deepEqual(readdirSync(h.runnerTemp), [], item.label);
    assert.equal(existsSync(join(h.root, "env")), false, item.label);
    assert.equal(existsSync(join(h.root, "path")), false, item.label);
  }
});

await test("cleans up staging directory and leaves GITHUB_ENV/GITHUB_PATH untouched on checksum mismatch", (t) => {
  const h = harness(t, { failShaArchive: "actionlint.tar.gz" });
  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /actionlint\.tar\.gz: FAILED/);
  assert.equal(h.curlCalls().length, 2);
  assert.deepEqual(readdirSync(h.runnerTemp), []);
  assert.equal(readFileSync(h.githubEnv, "utf8"), "");
  assert.equal(readFileSync(h.githubPath, "utf8"), "");
});

for (const [signal, expectedCode] of /** @type {const} */ ([
  ["SIGTERM", 143],
  ["SIGINT", 130],
  ["SIGHUP", 129],
])) {
  await test(`reaps in-flight download child, cleans staging dir, and exits ${expectedCode} on ${signal}`, async (t) => {
    const h = harness(t, { blockCurl: true });
    const child = h.spawnRun();
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });

    const stdoutDone = drainStream(child.stdout);
    const stderrDone = drainStream(child.stderr);
    /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
    const exitDone = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => resolve({ code, signal: sig }));
    });

    const deadline = Date.now() + 5_000;
    while (!existsSync(h.curlReadyFile)) {
      if (child.exitCode !== null || child.signalCode !== null) {
        const [, stderr] = await Promise.all([stdoutDone, stderrDone]);
        throw new Error(`script exited before curl started: ${stderr}`);
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for background curl stub to start");
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }

    const downloadPid = Number.parseInt(readFileSync(h.curlReadyFile, "utf8").trim(), 10);
    assert.ok(Number.isInteger(downloadPid) && downloadPid > 0);
    t.after(() => {
      try {
        process.kill(downloadPid, "SIGKILL");
      } catch {
        // Already reaped.
      }
    });

    await new Promise((resolve) => {
      setTimeout(resolve, 25);
    });
    child.kill(signal);

    const [exit, , stderr] = await Promise.all([exitDone, stdoutDone, stderrDone]);
    assert.equal(exit.signal, null, stderr);
    assert.equal(exit.code, expectedCode, stderr);

    assert.throws(() => process.kill(downloadPid, 0), { code: "ESRCH" });
    assert.deepEqual(readdirSync(h.runnerTemp), []);
    assert.equal(readFileSync(h.githubEnv, "utf8"), "");
    assert.equal(readFileSync(h.githubPath, "utf8"), "");
  });
}

await test("preserves pre-seeded GITHUB_ENV and GITHUB_PATH entries when appending", (t) => {
  const h = harness(t);
  writeFileSync(h.githubEnv, "EXISTING=1\n");
  writeFileSync(h.githubPath, "/existing/bin\n");

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  const dirs = readdirSync(h.runnerTemp);
  assert.equal(dirs.length, 1);
  const installDirName = dirs[0];
  assert.ok(installDirName !== undefined);
  const binDir = join(h.runnerTemp, installDirName, "bin");
  assert.equal(
    readFileSync(h.githubEnv, "utf8"),
    `EXISTING=1\nSHELLCHECK=${binDir}/shellcheck\nACTIONLINT=${binDir}/actionlint\nRUFF=${binDir}/ruff\n`,
  );
  assert.equal(readFileSync(h.githubPath, "utf8"), `/existing/bin\n${binDir}\n`);
});

await test("does not call kill on a reaped PID and cleans staging dir when curl exits non-zero", (t) => {
  const h = harness(t);
  writeTool(
    h.bin,
    "curl",
    `out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    out="$2"
    shift 2
  else
    shift
  fi
done
if [ "$out" = "actionlint.tar.gz" ]; then
  printf 'curl: simulated download failure\\n' >&2
  exit 22
fi
printf 'archive:%s\\n' "$out" > "$out"`,
  );

  const result = spawnSync("bash", ["-x", script], {
    encoding: "utf8",
    env: h.env,
    cwd: h.root,
  });
  assert.equal(result.status, 22, result.stderr);
  assert.match(result.stderr, /curl: simulated download failure/);
  assert.doesNotMatch(result.stderr, /^\++ kill /m);
  assert.deepEqual(readdirSync(h.runnerTemp), []);
  assert.equal(readFileSync(h.githubEnv, "utf8"), "");
  assert.equal(readFileSync(h.githubPath, "utf8"), "");
});

await test("cleans staging dir and leaves GITHUB_ENV/GITHUB_PATH untouched when tar extraction fails", (t) => {
  const h = harness(t);
  writeTool(
    h.bin,
    "tar",
    `printf 'tar: simulated corrupt archive\\n' >&2
exit 2`,
  );

  const result = h.run();
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /tar: simulated corrupt archive/);
  assert.deepEqual(readdirSync(h.runnerTemp), []);
  assert.equal(readFileSync(h.githubEnv, "utf8"), "");
  assert.equal(readFileSync(h.githubPath, "utf8"), "");
});
