import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { cliPath, exec, fileSha256Hex, invoke, refused } from "./fixtures/npm-release-fixture.mjs";
import { publicationFixture } from "./fixtures/npm-release-publication-fixture.mjs";

await test("release preparation and isolated lifecycle", async (suite) => {
  const f = publicationFixture(suite);

  await suite.test(
    "prepare validates --recovered and exact host/source options before calling prepareHost",
    async (t) => {
      const output = join(f.root, "not-prepared");
      const later = exec(
        "git",
        ["commit-tree", "HEAD^{tree}", "-p", f.ref, "-m", "Later commit"],
        f.source,
      );
      for (const [options, reason] of /** @type {const} */ ([
        [
          [
            "--recovered",
            f.directory,
            "--recovered-sha256",
            f.candidate.sha256,
            "--recovered-receipt-sha256",
            "0".repeat(64),
          ],
          /Selected draft receipt changed/,
        ],
        [["--official-version", "09.8.7"], /stable x\.y\.z/],
        [["--fork-ref", "main"], /prepare requires exact --fork-ref/],
        [["--source-ref", ""], /Invalid --source-ref/],
        [["--release-source", later], /not an ancestor of the candidate commit/],
        [["--recovered-sha256", f.candidate.sha256], /Invalid --recovered directory/],
        [
          ["--recovered-receipt-sha256", fileSha256Hex(join(f.directory, "release.json"))],
          /Invalid --recovered directory/,
        ],
      ])) {
        const result = await invoke(t, { ...f, output: join(f.root, "prep-val-out") }, "prepare", {
          args: [...f.args, "--output", output, ...options],
          environment: { GH_TOKEN: "" },
        });
        refused(result, reason);
        assert.deepEqual(result.requests, []);
        assert.equal(existsSync(output), false);
      }
    },
  );

  await suite.test(
    "release commands remove their temporary roots on isolated profile setup failure",
    async (t) => {
      const allocate = fs.mkdtempSync;
      const mock = t.mock.method(fs, "mkdtempSync", () => {
        const path = allocate(join(f.root, "isolated-"));
        writeFileSync(join(path, "home"), "blocks profile creation");
        return path;
      });
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
      for (const command of ["select", "prepare", "publish"]) {
        const result = await invoke(
          t,
          { ...f, output: join(f.root, `iso-out-${command}`) },
          command,
          {
            environment: f.environment,
            args: [
              ...f.args,
              "--output",
              join(f.root, "candidate"),
              "--qualification",
              f.qualification,
            ],
          },
        );
        refused(result, /ENOTDIR/);
        assert.equal(existsSync(string(mock.mock.calls.at(-1)?.result)), false, command);
      }
    },
  );

  await suite.test(
    "a failed consumer install cannot leave partial prepare output or change recovered bytes",
    async (t) => {
      const releasePath = join(f.directory, "release.json");
      const original = new Map(
        readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
      );
      const nativeSpawnSync = childProcess.spawnSync;
      const nativeExecFile = childProcess.execFile;
      const ai = "@earendil-works/pi-ai";
      const version = "9.8.7";
      /** @type {string[]} */
      const staged = [];
      /** @param {readonly string[]} args @param {string} cwd */
      const handleNpm = (args, cwd) => {
        if (args[0] === "ci") {
          for (const pkg of [codingAgent, ai, "typebox"]) {
            const directory = join(cwd, "node_modules", pkg);
            mkdirSync(join(directory, "dist"), { recursive: true });
            writeJson(join(directory, "package.json"), {
              name: pkg,
              version,
              bin: { pi: "dist/cli.js" },
            });
            writeFileSync(join(directory, "dist/index.js"), "");
            writeFileSync(join(directory, "dist/cli.js"), "");
          }
          const lockPath = join(cwd, "package-lock.json");
          const lock = readObject(lockPath);
          readRecord(readRecord(lock["packages"])[`node_modules/${codingAgent}`])["integrity"] =
            "sha512-fixture";
          writeJson(lockPath, lock);
          return { status: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "ls") {
          return {
            status: 0,
            stdout: JSON.stringify({
              dependencies: { [codingAgent]: { version }, [ai]: { version } },
            }),
            stderr: "",
          };
        }
        assert.deepEqual(args, ["install", "--omit=dev"]);
        const file = string(
          readRecord(readObject(join(cwd, "package.json"))["dependencies"])[f.name],
        );
        assert.match(file, /^file:/);
        const tarball = file.slice("file:".length);
        assert.equal(fileSha256Hex(tarball), f.candidate.sha256);
        staged.push(tarball);
        return { status: 42, stdout: "", stderr: "" };
      };
      const mock = t.mock.method(
        childProcess,
        "spawnSync",
        (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
        ) =>
          command === "npm"
            ? handleNpm(args, string(options.cwd))
            : nativeSpawnSync(command, args, options),
      );
      const mockExecFile = t.mock.method(
        childProcess,
        "execFile",
        (
          /** @type {string} */ command,
          /** @type {readonly string[]} */ args,
          /** @type {import("node:child_process").ExecFileOptionsWithStringEncoding} */ options,
          /** @type {(error: import("node:child_process").ExecFileException | null, stdout: string, stderr: string) => void} */ callback,
        ) => {
          if (command !== "npm") {
            return nativeExecFile(command, args, options, callback);
          }
          const result = handleNpm(args, string(options.cwd));
          const stub = { exitCode: result.status, signalCode: null, pid: undefined, stdin: null };
          queueMicrotask(() => {
            callback(
              result.status === 0
                ? null
                : Object.assign(new Error("npm failed"), { code: result.status }),
              result.stdout,
              result.stderr,
            );
          });
          return stub;
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        mockExecFile.mock.restore();
        syncBuiltinESMExports();
      });
      for (const output of [join(f.root, "uncreated"), f.directory]) {
        const result = await invoke(t, { ...f, output: join(f.root, "prep-fail-out") }, "prepare", {
          args: [
            ...f.args,
            "--output",
            output,
            "--recovered",
            f.directory,
            "--recovered-sha256",
            f.candidate.sha256,
            "--recovered-receipt-sha256",
            fileSha256Hex(releasePath),
          ],
        });
        refused(result, /npm exited 42/);
        const tarball = staged.at(-1);
        assert.ok(tarball?.endsWith(`/candidate/${f.candidate.filename}`) === true);
        assert.equal(existsSync(tarball), false);
        if (output !== f.directory) {
          assert.equal(existsSync(output), false);
        }
        assert.deepEqual(
          new Map(
            readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
          ),
          original,
        );
      }
      assert.equal(staged.length, 2);
    },
  );

  await suite.test(
    "SIGTERM during isolatedRelease aborts and reaps the live child before cleaning up the isolated root",
    async (t) => {
      const preload = join(f.root, "interrupt-preload.mjs");
      const fakeNpm = join(f.root, "fake-npm.mjs");
      const receipt = join(f.root, "allocated");
      const ready = join(f.root, "ready");
      const exited = join(f.root, "exited");
      const officialHostUrl = new URL("./fixtures/official-host.mjs", import.meta.url).href;
      const ai = "@earendil-works/pi-ai";
      writeFileSync(
        fakeNpm,
        `import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [subcommand] = process.argv.slice(2);
const cwd = process.cwd();
if (subcommand === "ci" && !process.argv.includes("--dry-run")) {
  for (const pkg of [${JSON.stringify(codingAgent)}, ${JSON.stringify(ai)}, "typebox"]) {
    const dir = join(cwd, "node_modules", pkg);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: pkg, version: "9.8.7", bin: { pi: "dist/cli.js" } }),
    );
    writeFileSync(join(dir, "dist/index.js"), "");
    writeFileSync(join(dir, "dist/cli.js"), "");
  }
  const lockPath = join(cwd, "package-lock.json");
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  lock.packages[${JSON.stringify(`node_modules/${codingAgent}`)}].integrity = "sha512-fixture";
  writeFileSync(lockPath, JSON.stringify(lock));
  process.exit(0);
}
if (subcommand === "ci") {
  process.exit(0);
}
if (subcommand === "ls") {
  process.stdout.write(
    JSON.stringify({
      dependencies: {
        ${JSON.stringify(codingAgent)}: { version: "9.8.7" },
        ${JSON.stringify(ai)}: { version: "9.8.7" },
      },
    }),
  );
  process.exit(0);
}
if (subcommand === "install") {
  process.once("SIGTERM", () => {
    globalThis.setTimeout(() => {
      try {
        writeFileSync(join(cwd, "child-finished"), "ok");
        writeFileSync(${JSON.stringify(exited)}, "ok");
      } catch (error) {
        writeFileSync(${JSON.stringify(exited)}, String(error));
      }
      process.exit(0);
    }, 40);
  });
  writeFileSync(${JSON.stringify(ready)}, cwd);
  globalThis.setTimeout(() => process.exit(1), 10_000);
}
`,
      );
      writeFileSync(
        preload,
        `import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { officialHost } from ${JSON.stringify(officialHostUrl)};
globalThis.fetch = officialHost("9.8.7");
const { execFile, spawnSync } = childProcess;
const { mkdtempSync } = fs;
childProcess.execFile = (command, args, ...rest) =>
  command === "npm"
    ? execFile(process.execPath, [${JSON.stringify(fakeNpm)}, ...args], ...rest)
    : execFile(command, args, ...rest);
childProcess.spawnSync = (command, args, ...rest) =>
  command === "npm"
    ? spawnSync(process.execPath, [${JSON.stringify(fakeNpm)}, ...args], ...rest)
    : spawnSync(command, args, ...rest);
fs.mkdtempSync = (prefix, options) => {
  const root = mkdtempSync(prefix, options);
  fs.writeFileSync(${JSON.stringify(receipt)}, root);
  return root;
};
syncBuiltinESMExports();
`,
      );
      const output = join(f.root, "prepared-interrupted");
      const childEnv = { ...process.env };
      delete childEnv["GH_TOKEN"];
      delete childEnv["PI_OFFICIAL_INSTALLER_CACHE"];
      delete childEnv["PI_OFFICIAL_INSTALLER_SHA256"];
      const child = spawn(
        process.execPath,
        [
          "--import",
          preload,
          cliPath,
          "prepare",
          "--repository",
          f.repository,
          "--source",
          f.source,
          "--source-ref",
          f.ref,
          "--release-source",
          f.ref,
          "--fork",
          f.fork,
          "--official-version",
          "9.8.7",
          "--output",
          output,
        ],
        { env: childEnv, stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderr += string(chunk);
      });
      const closed = once(child, "close");
      t.after(async () => {
        child.kill("SIGKILL");
        await closed;
      });
      const deadline = Date.now() + 10_000;
      while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
        await setTimeout(10);
      }
      assert.ok(existsSync(ready), `npm install did not start: ${stderr}`);
      const isolatedRoot = readFileSync(receipt, "utf8");
      assert.ok(existsSync(isolatedRoot));
      assert.match(
        readFileSync(join(readFileSync(ready, "utf8"), "package.json"), "utf8"),
        /file:/,
      );
      assert.ok(child.kill("SIGTERM"));
      assert.deepEqual(await closed, [128 + osConstants.signals.SIGTERM, null], stderr);
      assert.equal(existsSync(exited), true, "live child did not finish before parent exited");
      assert.equal(
        readFileSync(exited, "utf8"),
        "ok",
        "child saw ENOENT writing inside isolated root",
      );
      assert.equal(existsSync(isolatedRoot), false, "isolated root was not cleaned up");
      assert.equal(existsSync(output), false, "interrupted prepare must not create output");
      assert.doesNotMatch(stderr, /ENOENT/);
    },
  );
});
