import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { officialHost } from "./fixtures/official-host.mjs";
import {
  codingAgent,
  isolatedEnvironment,
  readObject,
  readRecord,
  writeJson,
} from "../scripts/common.mjs";
import { checkResources } from "../scripts/cli-probe.mjs";
import {
  hostIdentity,
  officialRelease,
  prepareHost,
  resolveHostTargets,
  selectDevelopmentHost,
  writeDevelopmentManifest,
} from "../scripts/hosts.mjs";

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
  let fetchCount = 0;
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    fetchCount++;
    return official(url);
  });
  const first = await resolveHostTargets({
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
  });
  assert.equal(first.officialVersion, version);
  assert.match(first.officialInstallerSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.ok(fetchCount > 0);

  fetchCount = 0;
  const cached = await resolveHostTargets({
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
    officialInstallerSha256: first.officialInstallerSha256,
  });
  assert.equal(cached.officialVersion, version);
  assert.equal(cached.officialInstallerSha256, first.officialInstallerSha256);
  assert.equal(fetchCount, 0, "Cached official installer should not re-fetch");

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
  assert.equal(fetchCount, 0);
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
  const agent = metadata(codingAgent, { "@earendil-works/pi-ai": "^0.86.1", chalk: "6.0.0" });
  const ai = metadata("@earendil-works/pi-ai", { "@earendil-works/pi-agent-core": "^0.86.1" });
  const core = metadata("@earendil-works/pi-agent-core");
  const responses = new Map([
    [`${codingAgent}/latest`, agent],
    [`${ai.name}/0.86.1`, ai],
    [`${core.name}/0.86.1`, core],
  ]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (/** @type {string|URL} */ url) => {
    const key = decodeURIComponent(new URL(url).pathname.slice(1));
    requests.push(key);
    assert.ok(responses.has(key), `Unexpected metadata request: ${key}`);
    return Response.json(responses.get(key));
  });
  const release = await officialRelease();
  assert.deepEqual(release.cohort, {
    [codingAgent]: "0.86.1",
    [ai.name]: "0.86.1",
    [core.name]: "0.86.1",
  });
  assert.equal(requests.length, 3);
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
  assert.equal(fetch.mock.callCount(), 0);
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
    writeJson(file, { devDependencies, peerDependencies });
    writeDevelopmentManifest(file, host);
    const selected = readObject(file);
    assert.deepEqual(selected.devDependencies, { ...devDependencies, ...host });
    assert.deepEqual(selected.peerDependencies, peerDependencies);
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

  const prepared = hostIdentity(host, env);
  const selected = selectDevelopmentHost(development, prepared, env);
  const installed = realpathSync.native(join(development, "node_modules"));
  const imports = readRecord(await import(pathToFileURL(join(installed, chord, entry)).href));
  assert.deepEqual(imports.default, [
    "development esbuild",
    "host-only",
    "@fixture/optional",
    "shared",
    "shared-peer",
  ]);
  assert.equal(readObject(join(installed, "shared/package.json")).version, "2.0.0");
  assert.ok(
    realpathSync.native(join(installed, chord, "node_modules/shared")) ===
      realpathSync.native(join(host, "node_modules/shared")),
  );
  const indirect = readRecord(
    await import(pathToFileURL(join(installed, durable, "index.js")).href),
  );
  assert.equal(indirect.default, imports.default);
  for (const name of [codingAgent, ...aliases]) {
    assert.equal(realpathSync.native(join(installed, name)), prepared.packageDirs[name]);
  }
  for (const name of [chord, durable]) {
    assert.ok(realpathSync.native(join(installed, name)) === join(installed, name));
  }
  assert.deepEqual(selected, prepared);
  assert.equal(hostIdentity(host, env).runtimeGraphSha256, prepared.runtimeGraphSha256);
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
await test("failed native host selection restores metadata and preserves caller-owned files", (t) => {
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
  assert.throws(
    () =>
      selectDevelopmentHost(
        root,
        unavailableHost(root, { [codingAgent]: join(root, "absent-package.tgz") }),
        isolatedEnvironment(root),
      ),
    /npm exited/,
  );
  assert.equal(readFileSync(file, "utf8"), original);
  assert.equal(readFileSync(join(root, "package-lock.json"), "utf8"), lock);
  assert.equal(readFileSync(marker, "utf8"), "preserve caller-owned content");
});

await test("host-provided Pi packages in dependencies or non-wildcard peerDependencies fail closed before npm install", (t) => {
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
    assert.throws(
      () => selectDevelopmentHost(root, unavailableHost(root, {}), isolatedEnvironment(root)),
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

await test("official installer provenance fails closed before installation", async (t) => {
  for (const fault of /** @type {const} */ ([
    "missing asset",
    "asset digest",
    "source origin",
    "cohort version",
    "cohort declarations",
  ])) {
    await t.test(fault, async (subtest) => {
      const root = mkdtempSync(join(tmpdir(), "pi-official-origin-"));
      subtest.after(() => rmSync(root, { recursive: true, force: true }));
      const version = "0.86.1";
      subtest.mock.method(globalThis, "fetch", officialHost(version, fault));
      const expected = {
        "missing asset": /Missing\/ambiguous official installer asset/,
        "asset digest": /Changed official installer asset/,
        "source origin": /differs from its release's source lock/,
        "cohort version": /Official lock version mismatch/,
        "cohort declarations": /Official lock declaration mismatch/,
      };
      await assert.rejects(
        resolveHostTargets({ officialVersion: version, forkRef: "b".repeat(40) }),
        expected[fault],
      );
      await assert.rejects(
        prepareHost(join(root, "host"), "official", version, isolatedEnvironment(root)),
        expected[fault],
      );
    });
  }
});
