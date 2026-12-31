import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { hostIdentity, selectDevelopmentHost } from "../scripts/hosts.mjs";
import { readObject } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { readRecord } from "../scripts/validation.mjs";
import { isolatedEnvironment } from "../scripts/workspace.mjs";

/** @param {string} directory @param {Record<string, unknown>} manifest @param {string} code */
function writePackage(directory, manifest, code) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "package.json"), `${JSON.stringify(manifest)}\n`);
  writeFileSync(join(directory, "index.js"), code);
}

await test("development Chord imports resolve esbuild alongside host-only dependencies without changing Pi", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-host-peers-"));
  const env = { ...isolatedEnvironment(root.path), npm_config_offline: "true" };
  const host = join(root.path, "host");
  const development = join(root.path, "development");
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
    const manifest = { name, version, type: "module", main: "index.js", ...fields };
    writePackage(
      join(host, "node_modules", name),
      manifest,
      `export default ${JSON.stringify(manifest.name)};`,
    );
  }
  writeFileSync(
    join(host, "package.json"),
    `${JSON.stringify({ dependencies: { [codingAgent]: version } })}\n`,
  );
  writeFileSync(join(host, "package-lock.json"), '{"lockfileVersion":3}\n');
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
    'import b from "esbuild";import r from "host-only";import s from "shared";import p from "shared-peer";import o from "@fixture/optional";export default [b,r,o,s,p];',
  );
  const devPackages = { esbuild: version, shared: "2.0.0", "shared-peer": "2.0.0" };
  for (const [name, release] of Object.entries(devPackages)) {
    writePackage(
      join(development, name),
      { name, version: release, type: "module", main: "index.js" },
      `export default "development ${name}";`,
    );
  }
  writeFileSync(
    join(development, "package.json"),
    `${JSON.stringify({ devDependencies: Object.fromEntries(Object.keys(devPackages).map((name) => [name, `file:./${name}`])) })}\n`,
  );
  const originalManifest = readFileSync(join(development, "package.json"));
  const originalLock = '{"name":"retained-lock","lockfileVersion":3}\n';
  writeFileSync(join(development, "package-lock.json"), originalLock);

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
  assert.equal(
    realpathSync.native(join(installed, chord, "node_modules/shared")),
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
    assert.equal(realpathSync.native(join(installed, name)), join(installed, name));
  }
  assert.deepEqual(selected, prepared);
  await assert.rejects(
    () => selectDevelopmentHost(host, prepared, env),
    /--source and --directory must be different/,
  );
});
