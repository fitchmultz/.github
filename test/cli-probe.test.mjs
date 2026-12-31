import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkResources, probeCli } from "../scripts/cli-probe.mjs";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { readRecord } from "../scripts/validation.mjs";

await test("checkResources enforces include/exclude precedence and literal vs glob matching", (t) => {
  const pkg = mkdtempSync(join(tmpdir(), "cli-probe-resources-"));
  t.after(() => rmSync(pkg, { recursive: true, force: true }));
  mkdirSync(join(pkg, "themes"), { recursive: true });
  writeFileSync(join(pkg, "themes", "dark.json"), "{}\n");
  writeFileSync(join(pkg, "themes", "light.json"), "{}\n");

  /** @param {readonly string[]} themes */
  const setThemes = (themes) =>
    writeJson(join(pkg, "package.json"), { name: "fixture-pkg", pi: { themes } });

  for (const themes of [
    ["themes/*.json", "!themes/*.json", "+themes/dark.json"],
    ["themes/*.json", "-themes/light.json"],
    ["themes/[dl]ark.json"],
  ]) {
    setThemes(themes);
    checkResources(pkg);
  }

  for (const [themes, expected] of /** @type {const} */ ([
    [["themes/*.json", "+themes/missing.json"], /Missing packaged themes: \+themes\/missing\.json/],
    [
      ["themes/*.json", "!themes/*.json", "+themes/dark.json", "-themes/dark.json"],
      /Missing packaged themes: themes\/\*\.json/,
    ],
    [["themes/dark.json", "-themes/dark.json"], /Missing packaged themes: themes\/dark\.json/],
    [["themes/dark.json", "!themes/*.json"], /Missing packaged themes: themes\/dark\.json/],
    [["themes/missing.json"], /Missing packaged themes: themes\/missing\.json/],
    [["themes/missing*.json"], /Missing packaged themes: themes\/missing\*\.json/],
  ])) {
    setThemes(themes);
    assert.throws(() => checkResources(pkg), expected);
  }

  // Glob character class in ! exclusion filters dark.json once light.json is absent.
  rmSync(join(pkg, "themes", "light.json"));
  setThemes(["themes/*.json", "!themes/[dl]ark.json"]);
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/\*\.json/);

  // Literal [cb].json passes via existsSync, while exact -path excludes it from glob matches.
  rmSync(join(pkg, "themes", "dark.json"));
  writeFileSync(join(pkg, "themes", "[cb].json"), "{}\n");
  setThemes(["themes/[cb].json"]);
  checkResources(pkg);
  setThemes(["themes/*.json", "-themes/[cb].json"]);
  assert.throws(() => checkResources(pkg), /Missing packaged themes: themes\/\*\.json/);
  writeFileSync(join(pkg, "themes", "b.json"), "{}\n");
  checkResources(pkg);
});

await test("checkResources rejects lexical, absolute, and symlink escapes", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "cli-probe-escape-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  writeFileSync(join(parent, "outside.ts"), "export default function () {}\n");
  writeFileSync(join(parent, "shared.json"), "{}\n");

  const pkg = join(parent, "pkg");
  mkdirSync(join(pkg, "themes", "sub"), { recursive: true });
  writeFileSync(join(pkg, "themes", "b.json"), "{}\n");
  writeFileSync(join(pkg, "themes", "*.json"), "{}\n");
  symlinkSync("../../shared.json", join(pkg, "themes", "shared.json"));
  symlinkSync("../../../shared.json", join(pkg, "themes", "sub", "shared.json"));

  for (const pi of [
    { extensions: ["../outside.ts"] },
    { extensions: ["../*.ts"] },
    { extensions: [join(parent, "outside.ts")] },
    { themes: ["themes/b.json", "+../shared.json"] },
    { themes: ["themes/shared.json"] },
    { themes: ["themes/*.json"] },
    { themes: ["themes/b.json", "+themes/shared.json"] },
    { themes: ["themes/**/*.json", "!themes/sub"] },
  ]) {
    writeJson(join(pkg, "package.json"), { name: "fixture-pkg", pi });
    assert.throws(() => checkResources(pkg), /escapes package directory/);
  }
});

await test("probeCli clears stale observation.json, records command metadata, and annotates failures", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cli-probe-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const probeDir = join(root, "probe");
  mkdirSync(probeDir, { recursive: true });
  const staleObservation = join(probeDir, "observation.json");
  writeJson(staleObservation, { stale: true });

  const failingCli = join(root, "fail-cli.mjs");
  writeFileSync(failingCli, 'console.error("probe stderr detail"); process.exit(7);\n');
  const stubHost = {
    directory: root,
    packageDir: root,
    packageDirs: {},
    version: "1.0.0",
    index: failingCli,
    cli: failingCli,
    indexSha256: "0".repeat(64),
    cliSha256: "0".repeat(64),
    cohort: {},
    companions: { typebox: "1.0.0" },
    runtimeLockSha256: "0".repeat(64),
    runtimeGraphSha256: "0".repeat(64),
  };

  assert.throws(
    () => probeCli(stubHost, root, probeDir, process.env),
    /CLI probe exited 7 \(no signal\)\nprobe stderr detail/,
  );
  assert.equal(existsSync(staleObservation), false);
  const command = readRecord(readObject(join(probeDir, "command.json")));
  assert.equal(command["timeoutMs"], 45_000);
  assert.equal(command["status"], 7);
  assert.equal(command["signal"], null);

  const badJsonCli = join(root, "bad-json-cli.mjs");
  writeFileSync(badJsonCli, 'console.log(JSON.stringify({ ok: true })); console.log("{broken");\n');
  assert.throws(
    () => probeCli({ ...stubHost, cli: badJsonCli }, root, probeDir, process.env),
    (error) =>
      error instanceof SyntaxError &&
      error.message.startsWith(`${join(probeDir, "stdout.jsonl")}:2:`),
  );
});
