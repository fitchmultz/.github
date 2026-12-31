import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { prepareHost, verifyForkArtifact } from "../scripts/hosts.mjs";
import { readObject, sha256 } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { compareCodeUnits, readRecord, records } from "../scripts/validation.mjs";
import {
  cleanDeclaration,
  createForkFixture,
  execFixture,
  optionalDependency,
  packForkCli,
  runPackFork,
} from "./fixtures/pack-fork.mjs";

const keywordProperties = [
  '  template: `prefix-${"label"}`',
  "  from",
  '  "../../example/from": string',
  "  module",
  '  "../../example/module": string',
  "  import",
  '  "../../example/import": string',
].join("\n");

const safeDeclarations = {
  "dist/[id].d.ts": "export type Id = string;",
  "dist/examples.d.ts": [
    '// import("../../telemetry/dist/index.js")',
    '/* export { Telemetry } from "../../telemetry/dist/index.js"; */',
    "export type Example = 'from \"../../telemetry/dist/index.js\"';",
    'export type Template = `import("../../telemetry/dist/index.js")`;',
    '/// <reference path="../../telemetry/dist/index.d.ts" />',
  ].join("\n"),
  "dist/keyword-properties.d.ts": `export interface Options {\n${keywordProperties}\n}\nexport type Settings = {\n${keywordProperties}\n};`,
};

await test("packs the pinned fork, verifies artifacts and safe declarations, and refuses reuse or tampering", async (t) => {
  const { root, source, output, env, ref, dataDir, callerDir, sourceLockBytes } = createForkFixture(
    t,
    { extraDeclarations: safeDeclarations },
  );

  execFixture(process.execPath, [packForkCli, "fork", "artifacts", ref], { cwd: root, env });
  const receipt = verifyForkArtifact(output);
  assert.equal(receipt["ref"], ref);
  assert.equal(receipt["node"], process.version);
  assert.equal(receipt["npm"], execFixture("npm", ["--version"], { cwd: source, env }));
  assert.equal(receipt["lockSha256"], sha256(join(source, "package-lock.json")));
  assert.equal(receipt["modelDataManifestSha256"], sha256(join(dataDir, ".manifest.json")));
  assert.deepEqual(
    records(receipt["packages"]).map(({ name, version }) => ({ name, version })),
    [{ name: codingAgent, version: "1.2.3" }],
  );

  const [pkg] = records(receipt["packages"]);
  assert.ok(pkg !== undefined && typeof pkg["file"] === "string");
  assert.match(pkg["file"], /^tarballs\/earendil-works-pi-coding-agent-1\.2\.3-[a-f0-9]{12}\.tgz$/);
  const tarball = join(output, pkg["file"]);
  assert.deepEqual(readdirSync(output).toSorted(compareCodeUnits), [
    "install-lock",
    "manifest.json",
    "package-lock.json",
    "package.json",
    "receipt.json",
    "tarballs",
  ]);
  assert.equal(readdirSync(join(output, "tarballs")).length, 1);
  assert.deepEqual(readFileSync(join(output, "install-lock/package-lock.json")), sourceLockBytes);

  const installed = readRecord(readObject(join(output, "package-lock.json"))["packages"]);
  assert.deepEqual(installed["node_modules/fixture-optional"], optionalDependency);
  assert.equal(readRecord(installed[`node_modules/${codingAgent}`])["integrity"], pkg["integrity"]);
  assert.equal(
    readRecord(installed[`node_modules/${codingAgent}`])["resolved"],
    `file:./${pkg["file"]}`,
  );

  assert.ok(
    execFixture("tar", ["-tf", tarball], { cwd: root, env })
      .split("\n")
      .includes("package/dist/[id].d.ts"),
  );
  assert.equal(
    execFixture("tar", ["-xOf", tarball, "package/payload.txt"], { cwd: root, env }),
    "built bytes from the pinned source",
  );
  assert.equal(
    execFixture("tar", ["-xOf", tarball, "package/dist/index.d.ts"], { cwd: root, env }),
    cleanDeclaration,
  );
  const packedManifest = readRecord(
    JSON.parse(execFixture("tar", ["-xOf", tarball, "package/package.json"], { cwd: root, env })),
  );
  assert.equal(packedManifest["name"], codingAgent);
  assert.equal(packedManifest["version"], "1.2.3");
  assert.equal(execFixture("git", ["status", "--porcelain"], { cwd: source, env }), "");
  assert.deepEqual(readdirSync(callerDir).toSorted(compareCodeUnits), [
    "package.json",
    "payload.txt",
  ]);

  const receiptBytes = readFileSync(join(output, "receipt.json"));
  const manifestBytes = readFileSync(join(output, "manifest.json"));
  const reused = runPackFork(["fork", "artifacts", ref], { cwd: root, env });
  assert.notEqual(reused.status, 0);
  assert.match(reused.stderr, /Output directory already exists/);
  assert.deepEqual(readFileSync(join(output, "receipt.json")), receiptBytes);
  assert.deepEqual(readFileSync(join(output, "manifest.json")), manifestBytes);
  assert.equal(sha256(tarball), pkg["sha256"]);

  writeFileSync(join(output, "package-lock.json"), "{}\n");
  await assert.rejects(
    prepareHost(join(root, "host"), "fork", output, env),
    /Changed fork install input: package-lock.json/,
  );
});

await test("packs using the fork's TypeScript without automation dependencies", (t) => {
  const { root, env, ref } = createForkFixture(t);
  const workflowScripts = join(root, "automation/scripts");
  mkdirSync(workflowScripts, { recursive: true });
  cpSync(packForkCli, join(workflowScripts, "pack-fork.mjs"));
  for (const file of [
    "fleet.mjs",
    "json-io.mjs",
    "npm-registry.mjs",
    "process.mjs",
    "validation.mjs",
    "workspace.mjs",
  ]) {
    cpSync(new URL(`../scripts/${file}`, import.meta.url), join(workflowScripts, file));
  }
  execFixture(process.execPath, [join(workflowScripts, "pack-fork.mjs"), "fork", "sparse", ref], {
    cwd: root,
    env,
  });
  assert.ok(existsSync(join(root, "sparse/receipt.json")));
});
