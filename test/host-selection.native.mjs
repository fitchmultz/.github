import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { selectDevelopmentHost } from "../scripts/hosts.mjs";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { run } from "../scripts/process.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { isolatedEnvironment } from "../scripts/workspace.mjs";
import { recordEvidenceJson, requireNativeHost } from "./fixtures/native-host.mjs";

const host = requireNativeHost();

await test("native development imports reuse the prepared SDK, TypeBox and transitive runtime graph", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-native-host-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const development = join(root, "development");
  mkdirSync(development);
  writeJson(join(development, "package.json"), {
    private: true,
    type: "module",
    devDependencies: { [codingAgent]: "0.0.0", typebox: "0.0.0" },
    peerDependencies: { [codingAgent]: "*" },
  });
  writeFileSync(join(development, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
  const originals = ["package.json", "package-lock.json"].map((file) =>
    readFileSync(join(development, file)),
  );
  const env = isolatedEnvironment(root);
  const selected = await selectDevelopmentHost(development, host, env);
  assert.deepEqual(selected, host);
  for (const [index, file] of ["package.json", "package-lock.json"].entries()) {
    assert.deepEqual(readFileSync(join(development, file)), originals[index]);
  }
  const typebox = string(host.packageDirs["typebox"]);
  const exports = readRecord(readObject(join(typebox, "package.json"))["exports"]);
  writeFileSync(
    join(development, "imports.mjs"),
    `import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { fileURLToPath } from "node:url";
import { SessionManager } from ${JSON.stringify(codingAgent)};
import { SessionManager as PreparedSessionManager } from ${JSON.stringify(pathToFileURL(host.index).href)};
import { Type } from "typebox";
import { Type as PreparedType } from ${JSON.stringify(pathToFileURL(join(typebox, string(readRecord(exports["."])["import"]))).href)};
assert.equal(SessionManager, PreparedSessionManager);
assert.equal(Type, PreparedType);
const selectedAi = fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"));
const preparedAi = ${JSON.stringify(join(string(host.packageDirs["@earendil-works/pi-ai"]), "package.json"))};
assert.equal(realpathSync(findPackageJSON("@earendil-works/pi-ai", import.meta.url)), preparedAi);
assert.equal(realpathSync(findPackageJSON("@aws-sdk/credential-provider-node", selectedAi)),
  realpathSync(findPackageJSON("@aws-sdk/credential-provider-node", preparedAi)));
assert.equal(realpathSync(fileURLToPath(import.meta.resolve(${JSON.stringify(codingAgent)}))), ${JSON.stringify(host.index)});
`,
  );
  run(process.execPath, [join(development, "imports.mjs")], { cwd: development, env });
});

await test("exact development overrides select the native host without changing unrelated overrides or distribution bytes", async (t) => {
  for (const { version, hasLock } of [
    { version: "1.0.0", hasLock: false },
    { version: "1.1.0", hasLock: true },
  ]) {
    await t.test(
      `development SDK ${version} (${hasLock ? "existing" : "no"} lockfile)`,
      async (subtest) => {
        const root = mkdtempSync(join(tmpdir(), "pi-native-exact-override-"));
        subtest.after(() => rmSync(root, { recursive: true, force: true }));
        const development = join(root, "development");
        mkdirSync(development);
        writeJson(join(development, "package.json"), {
          private: true,
          type: "module",
          devDependencies: {
            [codingAgent]: version,
            typebox: "1.3.27",
            "is-odd": "3.0.1",
            "is-even": "1.0.0",
          },
          peerDependencies: { [codingAgent]: "*" },
          overrides: {
            [`${codingAgent}@${version}`]: { undici: "8.12.2" },
            "typebox@1.3.27": "1.3.27",
            ...Object.fromEntries(
              Object.keys(host.packageDirs)
                .filter((name) => name !== codingAgent && name !== "typebox")
                .map((name) => [`${name}@^${version}`, { ".": version }]),
            ),
            "is-number@^6.0.0": "7.0.0",
            "is-even": { "is-odd": "3.0.1" },
          },
        });
        const file = join(development, "package.json");
        writeFileSync(file, readFileSync(file, "utf8").replaceAll("\n", "\r\n"));
        const lockFile = join(development, "package-lock.json");
        if (hasLock) {
          writeFileSync(lockFile, '{"lockfileVersion":3,"packages":{}}\n');
        }
        const original = readFileSync(file);
        const originalLock = hasLock ? readFileSync(lockFile) : null;
        const selected = await selectDevelopmentHost(development, host, isolatedEnvironment(root));
        assert.deepEqual(
          selected,
          host,
          "SDK, actual CLI, cohort, TypeBox, physical paths and runtime lock/graph must all match",
        );
        assert.equal(
          readObject(join(development, "node_modules/is-number/package.json"))["version"],
          "7.0.0",
          "unrelated version-qualified override still applies",
        );
        assert.equal(
          readObject(
            string(
              findPackageJSON(
                "is-odd",
                pathToFileURL(join(development, "node_modules/is-even/package.json")),
              ),
            ),
          )["version"],
          "3.0.1",
          "unrelated nested override still applies",
        );
        assert.deepEqual(readFileSync(file), original);
        if (originalLock !== null) {
          assert.deepEqual(readFileSync(lockFile), originalLock);
        } else {
          assert.equal(existsSync(lockFile), false);
        }
      },
    );
  }
});

await test("non-selected qualified overrides fail native npm validation and restore metadata", (t) => {
  for (const name of ["@earendil-works/selection-sentinel", "typebox-extra"]) {
    const root = mkdtempSync(join(tmpdir(), "pi-native-unrelated-override-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const file = join(root, "package.json");
    writeJson(file, {
      private: true,
      devDependencies: { [codingAgent]: "1.1.0" },
      peerDependencies: { [name]: "1.0.0" },
      peerDependenciesMeta: { [name]: { optional: true } },
      overrides: { [`${codingAgent}@1.1.0`]: { undici: "8.12.2" }, [`${name}@1.0.0`]: "2.0.0" },
    });
    const original = readFileSync(file);
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { selectDevelopmentHost } from ${JSON.stringify(new URL("../scripts/hosts.mjs", import.meta.url).href)};
await selectDevelopmentHost(${JSON.stringify(root)}, ${JSON.stringify(host)}, process.env);`,
      ],
      { env: isolatedEnvironment(root), encoding: "utf8" },
    );
    recordEvidenceJson(basename(root), {
      executable: process.execPath,
      status: result.status,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, output);
    assert.match(output, /EOVERRIDE/);
    assert.ok(output.includes(`Override for ${name}@`), output);
    assert.deepEqual(readFileSync(file), original);
    assert.equal(existsSync(join(root, "package-lock.json")), false);
  }
});
