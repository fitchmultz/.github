import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { probeCli, resourceNames } from "../scripts/cli-probe.mjs";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { probeModel } from "../scripts/observer/probe-model.mjs";
import { readRecord, records } from "../scripts/validation.mjs";
import { isolatedEnvironment } from "../scripts/workspace.mjs";
import { copyProbeEvidence, requireNativeHost } from "./fixtures/native-host.mjs";

/** @import { TestContext } from "node:test" */

const host = requireNativeHost();

/** @param {TestContext} t @param {string} code @param {{ extensions: readonly string[], themes?: readonly string[] } | null} [pi] */
function fixture(t, code, pi = { extensions: ["index.ts"] }) {
  const root = mkdtempSync(join(tmpdir(), "pi-compat-native-"));
  t.after(() => {
    try {
      copyProbeEvidence(join(root, "probes"), basename(root));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const extension = join(root, "extension");
  mkdirSync(extension);
  writeJson(join(extension, "package.json"), {
    name: "compatibility-fixture",
    type: "module",
    ...(pi !== null ? { pi } : {}),
  });
  writeFileSync(join(extension, "index.ts"), code);
  let attempt = 0;
  return {
    extension,
    probe: () =>
      probeCli(host, extension, join(root, "probes", String(++attempt)), isolatedEnvironment(root)),
  };
}

await test("real bundled CLI reports its exact host and the loaded extension's active tool", (t) => {
  const { extension, probe } = fixture(
    t,
    `import { Type } from "typebox";
export default function(pi) {
  pi.registerProvider("fixture-defaults", {
    baseUrl:"https://unused.invalid", apiKey:"offline-test-only", api:"openai-completions",
    models:["a","b"].map(id=>({id,name:id,reasoning:false,input:["text"],
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:128000,maxTokens:8192})),
    streamSimple(){throw new Error("No model requests in this fixture");}
  });
  const tool={label:"Echo",description:"Fixture",parameters:Type.Object({}),
    execute:async()=>({content:[{type:"text",text:"ok"}],details:{}})};
  pi.registerTool({...tool,name:"compatibility_fixture_echo"});
  pi.on("session_start",(_event,ctx)=>{
    if(ctx.model?.id==="a") pi.registerTool({...tool,name:"compatibility_fixture_model_a"});
  });
}`,
  );
  const agentDir = join(extension, "..", "home", ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const observations = ["a", "b"].map((id) => {
    writeJson(join(agentDir, "settings.json"), {
      defaultProvider: "fixture-defaults",
      defaultModel: id,
    });
    return probe();
  });
  assert.deepEqual(
    resourceNames(observations[0], "tools"),
    resourceNames(observations[1], "tools"),
  );
  assert.deepEqual(
    resourceNames(observations[0], "activeTools"),
    resourceNames(observations[1], "activeTools"),
  );
  for (const result of observations) {
    assert.deepEqual(result["selectedModel"], probeModel);
    assert.ok(
      records(result["tools"]).some((tool) => tool["name"] === "compatibility_fixture_echo"),
    );
    assert.ok(resourceNames(result, "activeTools").includes("compatibility_fixture_echo"));
    assert.equal(result["indexSha256"], host.indexSha256);
  }
});

await test("factory load and lifecycle errors cannot receive a green qualification", (t) => {
  for (const [code, expected] of /** @type {const} */ ([
    [
      'export default function() { throw new Error("broken consumer factory"); }',
      /broken consumer factory/,
    ],
    [
      'export default function(pi) { pi.on("session_start", () => { throw new Error("broken startup contract"); }); }',
      /Native extension lifecycle errors/,
    ],
  ])) {
    const { probe } = fixture(t, code);
    assert.throws(probe, expected);
  }
});

/** @returns {Record<string, unknown>} */
const themeFixture = () => ({
  ...readObject(join(host.packageDir, "dist/modes/interactive/theme/dark.json")),
  name: "qualification-theme-fixture",
});

await test("native theme acceptance honors package discovery, manifest selection and exclusions", (t) => {
  for (const [pi, names] of /** @type {const} */ ([
    [
      { extensions: ["index.ts"], themes: ["themes/*.json", "!themes/excluded.json"] },
      ["qualification-theme-fixture"],
    ],
    [null, ["qualification-theme-fixture"]],
    [{ extensions: ["index.ts"] }, []],
  ])) {
    const { extension, probe } = fixture(t, "export default function() {}", pi);
    mkdirSync(join(extension, "themes"));
    writeJson(join(extension, "themes", "valid.json"), themeFixture());
    if (pi !== null) {
      writeFileSync(join(extension, "themes", "excluded.json"), "{invalid json}");
    }
    const result = probe();
    assert.deepEqual(
      records(result["themes"]).map(({ name }) => name),
      names,
    );
    if (names.length > 0) {
      assert.equal(
        records(result["themes"])[0]?.["sourcePath"],
        join(extension, "themes", "valid.json"),
      );
    }
  }
});

await test("existing but invalid packaged themes cannot receive a green qualification", (t) => {
  const { extension, probe } = fixture(t, "export default function() {}", {
    extensions: ["index.ts"],
    themes: ["themes"],
  });
  mkdirSync(join(extension, "themes"));
  const missingColor = themeFixture();
  delete readRecord(missingColor["colors"])["accent"];
  const unresolvedColor = themeFixture();
  readRecord(unresolvedColor["colors"])["accent"] = "missing-fixture-variable";
  for (const content of [
    "{invalid json}",
    JSON.stringify(missingColor),
    JSON.stringify(unresolvedColor),
  ]) {
    writeFileSync(join(extension, "themes", "invalid.json"), content);
    assert.throws(probe, /Packaged theme acceptance failed/);
  }
});
