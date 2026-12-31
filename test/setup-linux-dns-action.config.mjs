import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { readRecord, records, string } from "../scripts/validation.mjs";
import { dnsSandbox } from "./fixtures/setup-linux-dns.mjs";

await test("the Linux DNS composite invokes the resolver setup from a caller workspace", (t) => {
  const action = fileURLToPath(new URL("../.github/actions/setup-linux-dns", import.meta.url));
  const config = readRecord(parse(readFileSync(join(action, "action.yml"), "utf8")));
  const runs = readRecord(config["runs"]);
  assert.equal(runs["using"], "composite");
  const step = records(runs["steps"]).find((entry) => entry["shell"] === "bash");
  assert.ok(step);
  assert.match(string(step["if"]), /runner\.os\s*==\s*'Linux'/);
  const h = dnsSandbox(t);
  const result = spawnSync("bash", ["-eo", "pipefail", "-c", string(step["run"])], {
    cwd: h.root,
    env: { ...h.env, GITHUB_ACTION_PATH: action },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(h.dropin));
});
