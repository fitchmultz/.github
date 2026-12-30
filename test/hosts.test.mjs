import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { officialHost } from "./fixtures/official-host.mjs";
import { readObject, sha256, sha256Hex, sha512Sri, writeJson } from "../scripts/json-io.mjs";
import { codingAgent, NPM_REGISTRY } from "../scripts/npm-registry.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { FORK_INSTALL_FILES, isolatedEnvironment } from "../scripts/workspace.mjs";
import { checkResources } from "../scripts/cli-probe.mjs";
import {
  hostIdentity,
  prepareHost,
  resolveHostTargets,
  selectDevelopmentHost,
  verifyForkArtifact,
  writeDevelopmentManifest,
} from "../scripts/hosts.mjs";
import { officialRelease } from "../scripts/official-installer.mjs";

/** @param {string} name */
const metadata = (name, dependencies = {}) => ({
  name,
  version: "0.86.1",
  dependencies,
  dist: { integrity: "sha512-fixture", tarball: `https://registry.npmjs.org/${name}/fixture.tgz` },
});

const sourceLock = `https://raw.githubusercontent.com/earendil-works/pi/${"a".repeat(40)}/packages/coding-agent/install-lock/package-lock.json`;

await test("host resolution recovers from transient gateway failures through the installer source lock", async (t) => {
  const version = "9.8.7";
  const official = officialHost(version);
  const main = "https://api.github.com/repos/fitchmultz/pi/commits/main";
  const forkRef = "b".repeat(40);
  const failures = new Map([
    [main, 502],
    [`https://registry.npmjs.org/${encodeURIComponent(codingAgent)}/latest`, 503],
    [`https://registry.npmjs.org/${encodeURIComponent("@earendil-works/pi-ai")}/${version}`, 504],
    [sourceLock, 503],
  ]);
  const delay = t.mock.method(timers, "setTimeout", async () => undefined);
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    const status = failures.get(url);
    if (status !== undefined) {
      failures.delete(url);
      return new Response(null, { status });
    }
    return url === main ? Response.json({ sha: forkRef }) : official(url);
  });
  assert.deepEqual(await resolveHostTargets(), { officialVersion: version, forkRef });
  assert.equal(failures.size, 0);
  assert.equal(delay.mock.callCount(), 4);
});

await test("host resolution recovers from a sustained 503 burst with exponential backoff", async (t) => {
  const version = "9.8.7";
  const official = officialHost(version);
  const main = "https://api.github.com/repos/fitchmultz/pi/commits/main";
  const forkRef = "b".repeat(40);
  const sourceLockUrl = `https://raw.githubusercontent.com/earendil-works/pi/${"a".repeat(40)}/packages/coding-agent/install-lock/package-lock.json`;
  let sourceAttempts = 0;
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    if (url === sourceLockUrl) {
      sourceAttempts++;
      if (sourceAttempts <= 4) {
        return new Response(null, { status: 503 });
      }
    }
    return url === main ? Response.json({ sha: forkRef }) : official(url);
  });
  assert.deepEqual(await resolveHostTargets(), { officialVersion: version, forkRef });
  assert.equal(sourceAttempts, 5);
  assert.deepEqual(delays, [500, 1000, 2000, 4000]);
});

await test("host resolution recovers from Retry-After 10s 503 and per-attempt TimeoutError on the installer source lock", async (t) => {
  const version = "9.8.7";
  const official = officialHost(version);
  const main = "https://api.github.com/repos/fitchmultz/pi/commits/main";
  const forkRef = "b".repeat(40);
  let sourceAttempts = 0;
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    if (url === sourceLock) {
      sourceAttempts++;
      if (sourceAttempts === 1) {
        return new Response(null, { status: 503, headers: { "Retry-After": "10" } });
      }
      if (sourceAttempts === 2) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
    }
    return url === main ? Response.json({ sha: forkRef }) : official(url);
  });
  assert.deepEqual(await resolveHostTargets(), { officialVersion: version, forkRef });
  assert.equal(sourceAttempts, 3);
  assert.deepEqual(delays, [10_000, 1000]);
});

await test("verified official installer cache eliminates redundant fetches and fails closed on digest mismatch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-official-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const version = "9.8.7";
  const official = officialHost(version);
  const cachePath = join(root, "official-installer.json");
  const fetch = t.mock.method(globalThis, "fetch", official);
  const first = await resolveHostTargets({
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
  });
  assert.equal(first.officialVersion, version);
  assert.match(first.officialInstallerSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.ok(fetch.mock.callCount() > 0);

  fetch.mock.resetCalls();
  const cached = await resolveHostTargets({
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
    officialInstallerSha256: first.officialInstallerSha256,
  });
  assert.equal(cached.officialVersion, version);
  assert.equal(cached.officialInstallerSha256, first.officialInstallerSha256);
  assert.equal(fetch.mock.callCount(), 0, "Cached official installer should not re-fetch");

  const forkRef = "b".repeat(40);
  assert.deepEqual(
    await resolveHostTargets({
      host: "fork",
      forkRef,
      officialInstallerCache: cachePath,
      officialInstallerSha256: first.officialInstallerSha256,
    }),
    { officialVersion: "", forkRef },
  );
  const cache = {
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
    officialInstallerSha256: first.officialInstallerSha256,
  };
  await assert.rejects(
    resolveHostTargets({ ...cache, officialVersion: "9.8.8" }),
    /Cached official installer version mismatch/,
  );
  const bundle = readObject(cachePath);
  writeJson(cachePath, { ...bundle, schema: 2 });
  await assert.rejects(
    resolveHostTargets({ ...cache, officialInstallerSha256: sha256(cachePath) }),
    /Unsupported cached official installer schema/,
  );

  writeFileSync(cachePath, '{"tampered":true}\n');
  await assert.rejects(
    resolveHostTargets({
      host: "official",
      officialVersion: version,
      officialInstallerCache: cachePath,
      officialInstallerSha256: first.officialInstallerSha256,
    }),
    /Cached official installer digest mismatch/,
  );
  assert.equal(fetch.mock.callCount(), 0);

  rmSync(cachePath);
  await assert.rejects(
    resolveHostTargets({ ...cache, officialInstallerSha256: "not-a-digest" }),
    /Invalid official installer cache digest/,
  );
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await resolveHostTargets(cache), first);
  assert.ok(fetch.mock.callCount() > 0, "Missing cache should use the verified publication");
  assert.equal(sha256(cachePath), first.officialInstallerSha256);
});

await test("installer source lock reports the final HTTP error after bounded retries", async (t) => {
  const official = officialHost();
  for (const status of [503, 404]) {
    await t.test(`HTTP ${status}`, async (subtest) => {
      let attempts = 0;
      subtest.mock.method(timers, "setTimeout", async () => undefined);
      subtest.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
        if (url === sourceLock) {
          attempts++;
          return new Response(null, { status });
        }
        return official(url);
      });
      await assert.rejects(resolveHostTargets({ host: "official" }), {
        message: `Official installer input: ${sourceLock} (HTTP ${status})`,
      });
      assert.equal(attempts, status === 503 ? 5 : 1);
    });
  }
});

await test("the official target includes the recursively published cohort at one exact stable version", async (t) => {
  const agent = {
    ...metadata(codingAgent, { "@earendil-works/pi-ai": "^0.86.1", chalk: "6.0.0" }),
    gitHead: "c".repeat(40),
  };
  const ai = metadata("@earendil-works/pi-ai", { "@earendil-works/pi-agent-core": "^0.86.1" });
  const core = metadata("@earendil-works/pi-agent-core", { [codingAgent]: "^0.86.1" });
  const responses = new Map([
    [`${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/latest`, agent],
    [`${NPM_REGISTRY}${encodeURIComponent(ai.name)}/0.86.1`, ai],
    [`${NPM_REGISTRY}${encodeURIComponent(core.name)}/0.86.1`, core],
  ]);
  /** @type {string[]} */
  const requests = [];
  t.mock.method(globalThis, "fetch", async (/** @type {string|URL} */ url) => {
    const key = String(url);
    requests.push(key);
    assert.ok(responses.has(key), `Unexpected metadata request: ${key}`);
    return Response.json(responses.get(key));
  });
  const release = await officialRelease();
  assert.deepEqual(release, {
    version: agent.version,
    integrity: agent.dist.integrity,
    tarball: agent.dist.tarball,
    gitHead: agent.gitHead,
    cohort: {
      [codingAgent]: agent.version,
      [ai.name]: ai.version,
      [core.name]: core.version,
    },
    packages: { [codingAgent]: agent, [ai.name]: ai, [core.name]: core },
  });
  assert.deepEqual(requests, [...responses.keys()]);
});

await test("malformed cohort members stop official resolution with their package identity", async (t) => {
  const name = "@earendil-works/pi-ai";
  const agent = metadata(codingAgent, { [name]: "^0.86.1" });
  const member = metadata(name);
  const url = `${NPM_REGISTRY}${encodeURIComponent(name)}/0.86.1`;
  /** @type {[unknown, RegExp][]} */
  const cases = [
    [{ ...member, name: "@earendil-works/unexpected" }, /Unexpected cohort package: .*pi-ai/],
    [{ ...member, version: "0.86.2" }, /Unexpected cohort release: .*pi-ai/],
    [{ ...member, dependencies: [] }, /Invalid cohort dependencies: .*pi-ai/],
    [
      { ...member, dist: { ...member.dist, tarball: "" } },
      /Missing cohort integrity or tarball: .*pi-ai/,
    ],
    [
      { ...member, dist: { ...member.dist, integrity: null } },
      /Missing cohort integrity or tarball: .*pi-ai/,
    ],
  ];
  for (const [body, message] of cases) {
    await t.test(String(message), async (subtest) => {
      subtest.mock.method(globalThis, "fetch", async (/** @type {string} */ request) =>
        request === url ? Response.json(body) : Response.json(agent),
      );
      await assert.rejects(officialRelease(), message);
    });
  }
  await t.test("invalid JSON identifies the URL", async (subtest) => {
    subtest.mock.method(globalThis, "fetch", async (/** @type {string} */ request) =>
      request === url ? new Response("{") : Response.json(agent),
    );
    await assert.rejects(
      officialRelease(),
      (error) => error instanceof SyntaxError && error.message.includes(url),
    );
  });
});

await test("an incompletely published cohort stops before extension qualification", async (t) => {
  t.mock.method(globalThis, "fetch", async (/** @type {string|URL} */ url) =>
    String(url).endsWith("/latest")
      ? Response.json(metadata(codingAgent, { "@earendil-works/pi-ai": "^0.86.1" }))
      : new Response("not yet published", { status: 404 }),
  );
  await assert.rejects(officialRelease(), /cohort is not fully published: @earendil-works\/pi-ai/);
});

await test("a prerelease cannot become the required official target", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not fetch");
  });
  await assert.rejects(officialRelease("0.87.0-beta.1"), /exact stable/);
  await assert.rejects(officialRelease("00.86.1"), /exact stable/);
  assert.equal(fetch.mock.callCount(), 0);
});

await test("exact npm metadata must match the requested release", async (t) => {
  const url = `${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/0.86.1`;
  let status = 200;
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string} */ request) => {
    assert.equal(request, url);
    return Response.json({ ...metadata(codingAgent), version: "0.86.2" }, { status });
  });
  await assert.rejects(
    officialRelease("0.86.1"),
    /Unexpected official release: .*@0\.86\.1 returned 0\.86\.2/,
  );
  status = 404;
  await assert.rejects(officialRelease("0.86.1"), /pi-coding-agent@0\.86\.1: HTTP 404/);
  assert.equal(fetch.mock.callCount(), 2);
});

await test("development pins outside the loader aliases change only when the host supplies them", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-host-pins-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "package.json");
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
    writeJson(file, { devDependencies, peerDependencies, overrides });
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
});

await test("missing loader aliases and runtime Pi dependencies still fail host selection", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-host-required-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "package.json");
  for (const field of ["devDependencies", "dependencies", "optionalDependencies"]) {
    const name =
      field === "devDependencies" ? "@earendil-works/pi-ai" : "@earendil-works/pi-schema";
    writeJson(file, { [field]: { [name]: "1.12.0" } });
    assert.throws(() => writeDevelopmentManifest(file, {}), {
      message: `Selected host does not supply ${name}`,
    });
  }
});

await test("development Chord imports resolve esbuild alongside host-only dependencies without changing Pi", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-host-peers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...isolatedEnvironment(root), npm_config_offline: "true" };
  const host = join(root, "host");
  const development = join(root, "development");
  const chord = "@earendil-works/chord";
  const durable = "@earendil-works/pi-durable";
  const aliases = [
    "@earendil-works/pi-ai",
    "@earendil-works/pi-agent-core",
    "@earendil-works/pi-tui",
    "typebox",
  ];
  const version = "1.0.0";
  const peer = {
    peerDependencies: { esbuild: "^1.0.0" },
    peerDependenciesMeta: { esbuild: { optional: true } },
  };
  const packages = {
    [codingAgent]: {
      bin: { pi: "dist/cli.js" },
      dependencies: Object.fromEntries(
        [chord, durable, "shared-peer", ...aliases].map((name) => [name, version]),
      ),
      ...peer,
    },
    [chord]: {
      dependencies: { "host-only": version, shared: version },
      optionalDependencies: { "@fixture/optional": version },
      ...peer,
      peerDependencies: { ...peer.peerDependencies, "shared-peer": "*" },
    },
    [durable]: { dependencies: { [chord]: version } },
    ...Object.fromEntries(aliases.map((name) => [name, {}])),
    "host-only": {},
    shared: {},
    "shared-peer": {},
    [`${chord}/node_modules/@fixture/optional`]: { name: "@fixture/optional" },
  };
  for (const [name, fields] of Object.entries(packages)) {
    const path = join(host, "node_modules", name);
    mkdirSync(path, { recursive: true });
    const manifest = { name, version, type: "module", main: "index.js", ...fields };
    writeJson(join(path, "package.json"), manifest);
    writeFileSync(join(path, "index.js"), `export default ${JSON.stringify(manifest.name)};`);
  }
  writeJson(join(host, "package.json"), { dependencies: { [codingAgent]: version } });
  writeJson(join(host, "package-lock.json"), { lockfileVersion: 3 });
  const dist = join(host, "node_modules", codingAgent, "dist");
  mkdirSync(dist);
  writeFileSync(join(dist, "index.js"), "");
  writeFileSync(join(dist, "cli.js"), "");
  const entry = "dist/node/esbuild.js";
  writeFileSync(
    join(host, "node_modules", durable, "index.js"),
    `export { default } from "${chord}/${entry}";`,
  );
  mkdirSync(join(host, "node_modules", chord, "dist/node"), { recursive: true });
  writeFileSync(
    join(host, "node_modules", chord, entry),
    `import build from "esbuild";
import required from "host-only";
import shared from "shared";
import sharedPeer from "shared-peer";
import optional from "@fixture/optional";
export default [build, required, optional, shared, sharedPeer];`,
  );
  const developmentPackages = { esbuild: version, shared: "2.0.0", "shared-peer": "2.0.0" };
  for (const [name, release] of Object.entries(developmentPackages)) {
    const path = join(development, name);
    mkdirSync(path, { recursive: true });
    writeJson(join(path, "package.json"), {
      name,
      version: release,
      type: "module",
      main: "index.js",
    });
    writeFileSync(join(path, "index.js"), `export default "development ${name}";`);
  }
  writeJson(join(development, "package.json"), {
    devDependencies: Object.fromEntries(
      Object.keys(developmentPackages).map((name) => [name, `file:./${name}`]),
    ),
  });
  const originalManifest = readFileSync(join(development, "package.json"));
  const originalLock = '{"name":"retained-lock","lockfileVersion":3}\n';
  writeFileSync(join(development, "package-lock.json"), originalLock);

  const graphLink = join(dist, "graph-link");
  symlinkSync("cli.js", graphLink, "file");
  const prepared = hostIdentity(host, env);
  const selected = await selectDevelopmentHost(development, prepared, env);
  assert.deepEqual(readFileSync(join(development, "package.json")), originalManifest);
  assert.equal(readFileSync(join(development, "package-lock.json"), "utf8"), originalLock);
  const installed = realpathSync.native(join(development, "node_modules"));
  const imports = readRecord(await import(pathToFileURL(join(installed, chord, entry)).href));
  assert.deepEqual(imports["default"], [
    "development esbuild",
    "host-only",
    "@fixture/optional",
    "shared",
    "shared-peer",
  ]);
  assert.equal(readObject(join(installed, "shared/package.json"))["version"], "2.0.0");
  assert.ok(
    realpathSync.native(join(installed, chord, "node_modules/shared")) ===
      realpathSync.native(join(host, "node_modules/shared")),
  );
  const indirect = readRecord(
    await import(pathToFileURL(join(installed, durable, "index.js")).href),
  );
  assert.equal(indirect["default"], imports["default"]);
  for (const name of [codingAgent, ...aliases]) {
    assert.equal(realpathSync.native(join(installed, name)), prepared.packageDirs[name]);
  }
  for (const name of [chord, durable]) {
    assert.ok(realpathSync.native(join(installed, name)) === join(installed, name));
  }
  assert.deepEqual(selected, prepared);
  assert.equal(hostIdentity(host, env).runtimeGraphSha256, prepared.runtimeGraphSha256);
  await assert.rejects(
    () => selectDevelopmentHost(host, prepared, env),
    /--source and --directory must be different/,
  );
  rmSync(graphLink);
  writeFileSync(graphLink, "link:cli.js");
  assert.notEqual(hostIdentity(host, env).runtimeGraphSha256, prepared.runtimeGraphSha256);
  const frameA = join(dist, "frame-a");
  const frameB = join(dist, "frame-b");
  writeFileSync(frameA, "X");
  writeFileSync(frameB, "Y");
  const splitGraph = hostIdentity(host, env).runtimeGraphSha256;
  rmSync(frameB);
  writeFileSync(frameA, "X\0frame-b\0f\0Y");
  assert.notEqual(hostIdentity(host, env).runtimeGraphSha256, splitGraph);
});

// These failure cases stop before host identity can be read.
/** @param {string} root @param {Record<string,string>} packageDirs @returns {import("../scripts/hosts.mjs").HostIdentity} */
function unavailableHost(root, packageDirs) {
  return {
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
  };
}
await test("failed native host selection restores metadata and preserves caller-owned files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-host-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "package.json");
  writeJson(file, {
    private: true,
    devDependencies: { [codingAgent]: "1.1.0" },
    peerDependencies: { [codingAgent]: "*" },
    overrides: { [`${codingAgent}@1.1.0`]: { undici: "8.12.2" }, "is-number@^6.0.0": "7.0.0" },
  });
  const original = readFileSync(file, "utf8");
  const lock = '{"name":"original public lock","lockfileVersion":3}\n';
  writeFileSync(join(root, "package-lock.json"), lock);
  mkdirSync(join(root, "node_modules"));
  const marker = join(root, "node_modules", "caller-owned.txt");
  writeFileSync(marker, "preserve caller-owned content");
  await assert.rejects(
    () =>
      selectDevelopmentHost(
        root,
        unavailableHost(tmpdir(), { [codingAgent]: join(root, "absent-package.tgz") }),
        isolatedEnvironment(root),
      ),
    /npm exited/,
  );
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(join(root, "package-lock.json"), "utf8"), lock);
  assert.equal(readFileSync(marker, "utf8"), "preserve caller-owned content");
});

await test("interrupting live npm restores both original metadata files after npm exits", async (t) => {
  for (const signal of /** @type {const} */ (["SIGINT", "SIGTERM"])) {
    const root = mkdtempSync(join(tmpdir(), "pi-host-interrupt-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "package.json");
    const lock = join(root, "package-lock.json");
    const ready = join(root, "ready");
    const exited = join(root, "exited");
    const manifest = `{\r\n  "devDependencies": {"${codingAgent}": "1.0.0"}\r\n}\r\n`;
    const originalLock = '{"lockfileVersion":3}\r\n';
    writeFileSync(file, manifest);
    if (signal === "SIGINT") {
      writeFileSync(lock, originalLock);
    }
    writeFileSync(
      join(root, "npm"),
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(lock)}, "npm lock");
process.once("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(${JSON.stringify(lock)}, "npm final lock");
    writeFileSync(${JSON.stringify(exited)}, "");
    process.exit(0);
  }, 30);
});
writeFileSync(${JSON.stringify(ready)}, "");
setTimeout(() => process.exit(1), 10_000);
`,
      { mode: 0o755 },
    );
    const host = unavailableHost(tmpdir(), { [codingAgent]: join(root, "selected-package") });
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import { selectDevelopmentHost } from ${JSON.stringify(new URL("../scripts/hosts.mjs", import.meta.url).href)};
try {
  await selectDevelopmentHost(${JSON.stringify(root)}, ${JSON.stringify(host)}, process.env);
} catch (error) {
  if (process.exitCode === undefined) throw error;
}
`,
      ],
      {
        env: { ...process.env, PATH: [root, process.env["PATH"]].join(delimiter) },
        stdio: "ignore",
      },
    );
    const closed = once(child, "close");
    t.after(async () => {
      child.kill("SIGKILL");
      await closed;
    });
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && child.exitCode === null && Date.now() < deadline) {
      await timers.setTimeout(10);
    }
    assert.ok(existsSync(ready), "npm did not start");
    assert.match(readFileSync(file, "utf8"), /file:.*selected-package/);
    assert.equal(readFileSync(lock, "utf8"), "npm lock");
    assert.ok(child.kill(signal));
    assert.deepEqual(await closed, [128 + osConstants.signals[signal], null]);
    assert.ok(existsSync(exited), "npm did not finish writing before restoration");
    assert.equal(readFileSync(file, "utf8"), manifest);
    if (signal === "SIGINT") {
      assert.equal(readFileSync(lock, "utf8"), originalLock);
    } else {
      assert.equal(existsSync(lock), false);
    }
  }
});

await test("host-provided Pi packages in dependencies or non-wildcard peerDependencies fail closed before npm install", async (t) => {
  const cases = [
    {
      label: "typebox in dependencies (pi-session-finder regression)",
      manifest: {
        name: "bad-deps-fixture",
        dependencies: { typebox: "^1.1.9", "@earendil-works/pi-schema": "^1.0.0" },
        peerDependencies: { [codingAgent]: "*" },
      },
      pattern: /Host-provided Pi packages must not appear in .* dependencies \(typebox\)/,
    },
    {
      label: "legacy @sinclair/typebox in optionalDependencies",
      manifest: {
        name: "bad-optional-fixture",
        optionalDependencies: { "@sinclair/typebox": "^0.34.0" },
      },
      pattern:
        /Host-provided Pi packages must not appear in .* optionalDependencies \(@sinclair\/typebox\)/,
    },
    {
      label:
        "versioned @earendil-works/pi-* in peerDependencies (pi-agent-browser-native / pi-mcp-adapter regression)",
      manifest: {
        name: "bad-peers-fixture",
        devDependencies: {
          [codingAgent]: "1.0.0",
          "@earendil-works/pi-tui": "1.0.0",
          typebox: "1.1.9",
        },
        peerDependencies: {
          [codingAgent]: ">=1.0.0",
          "@earendil-works/pi-tui": "^1.0.0",
          typebox: "*",
        },
      },
      pattern:
        /Host-provided Pi packages in .* peerDependencies must use "\*" \(@earendil-works\/pi-coding-agent: ">=1\.0\.0", @earendil-works\/pi-tui: "\^1\.0\.0"\)/,
    },
  ];
  for (const { label, manifest, pattern } of cases) {
    const root = mkdtempSync(join(tmpdir(), "pi-host-provided-guard-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "package.json");
    writeJson(file, manifest);
    const original = readFileSync(file, "utf8");
    await assert.rejects(
      () => selectDevelopmentHost(root, unavailableHost(tmpdir(), {}), isolatedEnvironment(root)),
      pattern,
      label,
    );
    assert.equal(
      readFileSync(file, "utf8"),
      original,
      "manifest stays untouched on validation failure",
    );
    assert.throws(() => checkResources(root), pattern, `${label} (checkResources)`);
  }

  const validRoot = mkdtempSync(join(tmpdir(), "pi-host-provided-valid-"));
  t.after(() => rmSync(validRoot, { recursive: true, force: true }));
  writeJson(join(validRoot, "package.json"), {
    name: "valid-extension-fixture",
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
  checkResources(validRoot);
});

await test("official installer follows annotated tags to the pinned source commit", async (t) => {
  for (const [fault, tags] of /** @type {const} */ ([
    ["annotated tag", ["b"]],
    ["chained tags", ["b", "c"]],
  ])) {
    await t.test(fault, async (subtest) => {
      const fetch = subtest.mock.method(globalThis, "fetch", officialHost("9.8.7", fault));
      assert.deepEqual(await resolveHostTargets({ host: "official" }), {
        officialVersion: "9.8.7",
        forkRef: "",
      });
      assert.deepEqual(
        fetch.mock.calls
          .map((call) => string(call.arguments[0]))
          .filter((url) => url.includes("/git/tags/")),
        tags.map(
          (tag) => `https://api.github.com/repos/earendil-works/pi/git/tags/${tag.repeat(40)}`,
        ),
      );
      assert.ok(fetch.mock.calls.some((call) => call.arguments[0] === sourceLock));
    });
  }
});

await test("official installer provenance fails closed before installation", async (t) => {
  const faults = {
    "missing asset": /Missing\/ambiguous official installer asset/,
    "duplicate asset": /Missing\/ambiguous official installer asset/,
    "asset URL": /installer asset URL mismatch: pi-coding-agent-install-package-lock.json/,
    "asset digest": /Changed official installer asset/,
    "malformed asset digest": /Invalid official installer asset digest/,
    "source origin": /differs from its release's source lock: package\.json at a{40}/,
    "sums mismatch": /Official SHA256SUMS mismatch/,
    "cohort version": /Official lock version mismatch/,
    "cohort declarations": /Official lock declaration mismatch/,
    "malformed tag SHA": /Official release tag must identify a source commit/,
    "tag cycle": /annotated tag cycle/,
    draft: /Official release is a draft/,
    prerelease: /Official release is a prerelease/,
  };
  for (const [fault, expected] of Object.entries(faults)) {
    await t.test(fault, async (subtest) => {
      const root = mkdtempSync(join(tmpdir(), "pi-official-origin-"));
      subtest.after(() => rmSync(root, { recursive: true, force: true }));
      const version = "0.86.1";
      const fetch = subtest.mock.method(globalThis, "fetch", officialHost(version, fault));
      await assert.rejects(
        resolveHostTargets({ officialVersion: version, forkRef: "b".repeat(40) }),
        expected,
      );
      const host = join(root, "host");
      await assert.rejects(
        prepareHost(host, "official", version, isolatedEnvironment(root), {}),
        expected,
      );
      assert.equal(existsSync(host), false);
      mkdirSync(host);
      await assert.rejects(
        prepareHost(host, "official", version, isolatedEnvironment(root), {}),
        expected,
      );
      assert.equal(existsSync(join(host, "package.json")), false);
      assert.equal(existsSync(join(host, "package-lock.json")), false);
      const requests = fetch.mock.calls.map((call) => string(call.arguments[0]));
      if (fault === "malformed tag SHA") {
        assert.ok(!requests.some((url) => url.includes("/git/tags/")));
      }
      if (fault === "malformed asset digest" || fault === "asset URL") {
        assert.ok(
          !requests.some((url) => url.endsWith("/pi-coding-agent-install-package-lock.json")),
        );
      }
    });
  }
});

await test("fork receipts verify the clean native artifact, installer inputs, and both archive digests", async (t) => {
  const ref = "a".repeat(40);
  const bytes = Buffer.alloc(64 * 1024 + 3, "a");
  const file = "tarballs/coding-agent.tgz";
  const pkg = {
    name: codingAgent,
    version: "0.86.1",
    file,
    sha256: sha256Hex(bytes),
    integrity: sha512Sri(bytes),
  };
  const artifact = {
    name: pkg.name,
    version: pkg.version,
    tarball: file,
    integrity: pkg.integrity,
  };
  /** @type {{label: string, message?: RegExp, dirty?: boolean, packages?: object[], artifacts?: object[], omitInstallFile?: boolean, changeInstallFile?: boolean}[]} */
  const cases = [
    { label: "valid" },
    {
      label: "duplicate package",
      packages: [pkg, pkg],
      artifacts: [artifact, artifact],
      message: /Duplicate fork artifact package: .*pi-coding-agent/,
    },
    {
      label: "archive path escape",
      packages: [{ ...pkg, file: "tarballs/../coding-agent.tgz" }],
      message: /Fork archive must stay in its artifact directory/,
    },
    {
      label: "archive SHA-256",
      packages: [{ ...pkg, sha256: "0".repeat(64) }],
      message: /Changed fork artifact: .*pi-coding-agent/,
    },
    {
      label: "archive SHA-512",
      packages: [{ ...pkg, integrity: "sha512-wrong" }],
      artifacts: [{ ...artifact, integrity: "sha512-wrong" }],
      message: /Changed fork artifact integrity: .*pi-coding-agent/,
    },
    {
      label: "missing installer input",
      omitInstallFile: true,
      message: /Fork artifact must carry source and consumer installer inputs/,
    },
    {
      label: "changed installer input",
      changeInstallFile: true,
      message: /Changed fork install input: package\.json/,
    },
    {
      label: "dirty source",
      dirty: true,
      message: /Fork artifacts do not identify the exact clean source/,
    },
    {
      label: "package count",
      artifacts: [artifact, { ...artifact, name: "@earendil-works/pi-ai" }],
      message: /Fork package count differs from manifest/,
    },
  ];
  for (const {
    label,
    message,
    dirty = false,
    packages = [pkg],
    artifacts = [artifact],
    omitInstallFile,
    changeInstallFile,
  } of cases) {
    await t.test(label, (subtest) => {
      const root = mkdtempSync(join(tmpdir(), "pi-fork-artifact-"));
      subtest.after(() => rmSync(root, { recursive: true, force: true }));
      mkdirSync(join(root, "tarballs"));
      writeFileSync(join(root, file), bytes);
      mkdirSync(join(root, "install-lock"));
      const installFiles = Object.fromEntries(
        FORK_INSTALL_FILES.filter(
          (input) => !(omitInstallFile === true && input === "package.json"),
        ).map((input) => {
          const path = join(root, input);
          writeJson(path, {});
          return [input, sha256(path)];
        }),
      );
      if (changeInstallFile === true) {
        writeJson(join(root, "package.json"), { unexpected: true });
      }
      const manifest = join(root, "manifest.json");
      writeJson(manifest, { source: { commit: ref, dirty }, packages: artifacts });
      const receipt = { ref, artifactManifestSha256: sha256(manifest), installFiles, packages };
      writeJson(join(root, "receipt.json"), receipt);
      if (message === undefined) {
        assert.deepEqual(verifyForkArtifact(root), receipt);
      } else {
        assert.throws(() => verifyForkArtifact(root), message);
      }
    });
  }
});

await test("resolve-hosts CLI documents outputs, writes pinned fork identities offline, and rejects unknown flags", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-resolve-hosts-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const output = join(root, "output");
  const cachePath = join(root, "installer.json");
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/resolve-hosts.mjs", ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output, PI_OFFICIAL_INSTALLER_CACHE: cachePath },
    });
  const help = invoke("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /official-installer-sha256/);
  const invalid = invoke("--unknown");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown option '--unknown'/);
  assert.equal(existsSync(output), false);
  const ref = "b".repeat(40);
  const resolved = invoke("--host", "fork", "--fork-ref", ref);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(JSON.parse(resolved.stdout), { officialVersion: "", forkRef: ref });
  assert.equal(
    readFileSync(output, "utf8"),
    `official-version=\nfork-ref=${ref}\nofficial-installer-sha256=\n`,
  );
  assert.equal(existsSync(cachePath), false);
});
