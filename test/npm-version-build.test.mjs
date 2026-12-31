import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fixture,
  read,
  write,
  integrity,
  officialHostFixture,
  packFixture,
  success,
} from "./fixtures/npm-version-harness.mjs";

await test("the comparison rebuilds path-sensitive packages in the published layout", (t) => {
  const f = fixture(t);
  const manifest = read(join(f.writer, "package.json"));
  manifest["files"] = ["index.js"];
  manifest["scripts"] = { build: "node build.cjs" };
  write(join(f.writer, "package.json"), manifest);
  const index = join(f.writer, "index.js");
  writeFileSync(
    index,
    "module.exports = true;\n// ../official/host/node_modules/@earendil-works/pi-coding-agent/dist/index.js\n",
  );
  const tarballPath = packFixture(f.root, f.writer);
  writeFileSync(index, "module.exports = true;\n");
  writeFileSync(
    join(f.writer, "build.cjs"),
    `const entry = require.resolve("@earendil-works/pi-coding-agent/dist/index.js");
require("node:assert/strict").equal(require(entry), true);
const origin = require("node:path").relative(process.cwd(), entry);
require("node:fs").appendFileSync("index.js", "// " + origin + "\\n");
`,
  );
  const main = f.advance("Build an unchanged package");
  const s = f.state();
  s.registry.versions["4.0.0"] = {
    ...manifest,
    dist: {
      tarball: "https://registry.npmjs.org/pi-oracle/-/pi-oracle-4.0.0.tgz",
      integrity: integrity(readFileSync(tarballPath)),
    },
  };
  f.setState({ ...s, tarballPath, officialHost: officialHostFixture(f.root) });

  const unchanged = f.reconcile();
  success(unchanged);
  assert.match(unchanged.stdout, /Main builds the package published as v4\.0\.0/);
  assert.equal(f.ref(), main);
  writeFileSync(index, "module.exports = false;\n");
  const changed = f.advance("Change the files installed from the npm package");
  const result = f.reconcile();
  success(result);
  assert.match(result.stdout, /Main changes the published pi-oracle@4\.0\.0: index\.js differs/);
  assert.notEqual(f.ref(), changed);
});
