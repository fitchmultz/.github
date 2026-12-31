import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { checkResources } from "../scripts/cli-probe.mjs";
import {
  hostIdentity,
  selectDevelopmentHost,
  writeDevelopmentManifest,
} from "../scripts/hosts.mjs";
import { readObject } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";

/** @import { HostIdentity } from "../scripts/hosts.mjs" */

/** @param {string} path @param {unknown} value */
const writeFixtureJson = (path, value) => writeFileSync(path, `${JSON.stringify(value)}\n`);

/** @param {string} root @param {Record<string, string>} packageDirs @returns {HostIdentity} */
const unavailableHost = (root, packageDirs) => ({
  directory: root,
  packageDir: root,
  packageDirs,
  version: "0.86.1",
  index: join(root, "index.js"),
  cli: join(root, "cli.js"),
  indexSha256: "",
  cliSha256: "",
  cohort: {},
  companions: { typebox: undefined },
  runtimeLockSha256: "",
  runtimeGraphSha256: "",
});

/** @param {string} bin @param {string} body */
const writeFakeNpm = (bin, body) =>
  writeFileSync(join(bin, "npm"), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });

await test("development pins outside loader aliases change only when supplied; required Pi deps fail closed", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-pins-"));
  const file = join(root.path, "package.json");
  const durable = "@earendil-works/pi-durable";
  const roam = "@earendil-works/pi-roam";
  const devDependencies = { [durable]: "1.12.0", [roam]: "1.12.0" };
  const peerDependencies = { [roam]: "^1.12.0" };
  for (const host of [
    { [codingAgent]: "file:/official/agent" },
    { [codingAgent]: "file:/fork/agent", [durable]: "file:/fork/durable" },
  ]) {
    const overrides = {
      [codingAgent]: "1.0.0",
      [`${codingAgent}@1.0.0`]: { typebox: "1.0.0" },
      [`${durable}@1.12.0`]: { "is-number": "7.0.0" },
      "is-number@^6.0.0": "7.0.0",
    };
    writeFixtureJson(file, { devDependencies, peerDependencies, overrides });
    writeDevelopmentManifest(file, host);
    const selected = readObject(file);
    assert.deepEqual(selected["devDependencies"], { ...devDependencies, ...host });
    assert.deepEqual(selected["peerDependencies"], peerDependencies);
    assert.deepEqual(selected["overrides"], {
      "is-number@^6.0.0": "7.0.0",
      ...(host[durable] === undefined
        ? { [`${durable}@1.12.0`]: overrides[`${durable}@1.12.0`] }
        : {}),
      ...host,
    });
  }

  for (const field of ["devDependencies", "dependencies", "optionalDependencies"]) {
    const name =
      field === "devDependencies" ? "@earendil-works/pi-ai" : "@earendil-works/pi-schema";
    writeFixtureJson(file, { [field]: { [name]: "1.12.0" } });
    assert.throws(() => writeDevelopmentManifest(file, {}), {
      message: `Selected host does not supply ${name}`,
    });
  }
});

await test("host-provided Pi packages in dependencies or non-wildcard peerDependencies fail closed before npm install", async () => {
  /** @type {[Record<string, unknown>, RegExp][]} */
  const invalid = [
    [
      {
        dependencies: { typebox: "^1.1.9", "@earendil-works/pi-schema": "^1.0.0" },
        peerDependencies: { [codingAgent]: "*" },
      },
      /Host-provided Pi packages must not appear in .* dependencies \(typebox\)/,
    ],
    [
      { optionalDependencies: { "@sinclair/typebox": "^0.34.0" } },
      /Host-provided Pi packages must not appear in .* optionalDependencies \(@sinclair\/typebox\)/,
    ],
    [
      {
        devDependencies: { [codingAgent]: "1.0.0", "@earendil-works/pi-tui": "1.0.0" },
        peerDependencies: {
          [codingAgent]: ">=1.0.0",
          "@earendil-works/pi-tui": "^1.0.0",
          typebox: "*",
        },
      },
      /Host-provided Pi packages in .* peerDependencies must use "\*" \(@earendil-works\/pi-coding-agent: ">=1\.0\.0", @earendil-works\/pi-tui: "\^1\.0\.0"\)/,
    ],
  ];
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-provided-"));
  const file = join(root.path, "package.json");
  for (const [manifest, pattern] of invalid) {
    writeFixtureJson(file, manifest);
    const original = readFileSync(file, "utf8");
    await assert.rejects(
      () => selectDevelopmentHost(root.path, unavailableHost(tmpdir(), {}), {}),
      pattern,
    );
    assert.equal(readFileSync(file, "utf8"), original);
    assert.throws(() => checkResources(root.path), pattern);
  }
  writeFixtureJson(file, {
    dependencies: {
      "@earendil-works/pi-schema": "^1.0.0",
      "@earendil-works/pi-codemode": "^1.0.0",
    },
    devDependencies: {
      [codingAgent]: "1.0.0",
      "@earendil-works/pi-tui": "1.0.0",
      typebox: "1.1.9",
    },
    peerDependencies: { [codingAgent]: "*", "@earendil-works/pi-tui": "*", typebox: "*" },
  });
  checkResources(root.path);
});

await test("hostIdentity runtimeGraphSha256 distinguishes symlinks from files and prevents framing collisions", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-graph-"));
  const bin = join(root.path, "bin");
  const host = join(root.path, "host");
  const dist = join(host, "node_modules", codingAgent, "dist");
  const typebox = join(host, "node_modules", "typebox");
  mkdirSync(bin);
  mkdirSync(dist, { recursive: true });
  mkdirSync(typebox, { recursive: true });
  writeFixtureJson(join(host, "package-lock.json"), { lockfileVersion: 3 });
  writeFixtureJson(join(host, "node_modules", codingAgent, "package.json"), {
    name: codingAgent,
    version: "1.0.0",
    bin: { pi: "dist/cli.js" },
  });
  writeFixtureJson(join(typebox, "package.json"), { name: "typebox", version: "1.0.0" });
  writeFileSync(join(dist, "index.js"), "");
  writeFileSync(join(dist, "cli.js"), "");
  writeFakeNpm(
    bin,
    `process.stdout.write(${JSON.stringify(JSON.stringify({ dependencies: { [codingAgent]: { version: "1.0.0" } } }))});`,
  );
  const env = { ...process.env, PATH: bin };
  const graphLink = join(dist, "graph-link");
  symlinkSync("cli.js", graphLink, "file");
  const withSymlink = hostIdentity(host, env).runtimeGraphSha256;
  rmSync(graphLink);
  writeFileSync(graphLink, "link:cli.js");
  assert.notEqual(hostIdentity(host, env).runtimeGraphSha256, withSymlink);

  const frameA = join(dist, "frame-a");
  const frameB = join(dist, "frame-b");
  writeFileSync(frameA, "X");
  writeFileSync(frameB, "Y");
  const splitGraph = hostIdentity(host, env).runtimeGraphSha256;
  rmSync(frameB);
  writeFileSync(frameA, "X\0frame-b\0f\0Y");
  assert.notEqual(hostIdentity(host, env).runtimeGraphSha256, splitGraph);
});

await test("failed host selection restores metadata and preserves caller-owned files", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-selection-"));
  const bin = join(root.path, "bin");
  const checkout = join(root.path, "checkout");
  mkdirSync(bin);
  mkdirSync(join(checkout, "node_modules"), { recursive: true });
  const file = join(checkout, "package.json");
  const lockFile = join(checkout, "package-lock.json");
  writeFixtureJson(file, {
    private: true,
    devDependencies: { [codingAgent]: "1.1.0" },
    peerDependencies: { [codingAgent]: "*" },
    overrides: { [`${codingAgent}@1.1.0`]: { undici: "8.12.2" }, "is-number@^6.0.0": "7.0.0" },
  });
  const original = readFileSync(file, "utf8");
  const lock = '{"name":"original public lock","lockfileVersion":3}\n';
  writeFileSync(lockFile, lock);
  const marker = join(checkout, "node_modules", "caller-owned.txt");
  writeFileSync(marker, "preserve caller-owned content");
  writeFakeNpm(
    bin,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lockFile)}, "partial npm lock");
process.exit(1);`,
  );
  await assert.rejects(
    () =>
      selectDevelopmentHost(
        checkout,
        unavailableHost(tmpdir(), { [codingAgent]: join(root.path, "selected-package") }),
        { PATH: bin },
      ),
    /npm exited 1/,
  );
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(lockFile, "utf8"), lock);
  assert.equal(readFileSync(marker, "utf8"), "preserve caller-owned content");
});

await test("interrupting live npm restores both original metadata files after npm exits", async () => {
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
    using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-interrupt-"));
    const file = join(root.path, "package.json");
    const lock = join(root.path, "package-lock.json");
    const ready = join(root.path, "ready");
    const exited = join(root.path, "exited");
    const manifest = `{\r\n  "devDependencies": {"${codingAgent}": "1.0.0"}\r\n}\r\n`;
    const originalLock = '{"lockfileVersion":3}\r\n';
    writeFileSync(file, manifest);
    if (signal === "SIGINT") {
      writeFileSync(lock, originalLock);
    }
    writeFakeNpm(
      root.path,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lock)}, "npm lock");
process.once("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(lock)}, "npm final lock");
    writeFileSync(${JSON.stringify(exited)}, "");
    process.exit(0);
  }, 30);
});
writeFileSync(${JSON.stringify(ready)}, "");
setTimeout(() => process.exit(1), 10_000);`,
    );
    const host = unavailableHost(tmpdir(), { [codingAgent]: join(root.path, "selected-package") });
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { selectDevelopmentHost } from ${JSON.stringify(new URL("../scripts/hosts.mjs", import.meta.url).href)};
try { await selectDevelopmentHost(${JSON.stringify(root.path)}, ${JSON.stringify(host)}, process.env); }
catch (error) { if (process.exitCode === undefined) throw error; }`,
      ],
      { env: { ...process.env, PATH: root.path }, stdio: "ignore" },
    );
    const closed = once(child, "close");
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
        await timers.setTimeout(10);
      }
      assert.ok(existsSync(ready), "npm did not start");
      assert.match(readFileSync(file, "utf8"), /file:.*selected-package/);
      assert.equal(readFileSync(lock, "utf8"), "npm lock");
      assert.ok(child.kill(signal));
      assert.deepEqual(await closed, [128 + osConstants.signals[signal], null]);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await closed;
      }
    }
    assert.ok(existsSync(exited), "npm did not finish writing before restoration");
    assert.equal(readFileSync(file, "utf8"), manifest);
    if (signal === "SIGINT") {
      assert.equal(readFileSync(lock, "utf8"), originalLock);
    } else {
      assert.equal(existsSync(lock), false);
    }
  }
});
