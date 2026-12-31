import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { qualityCheckout } from "./fixtures/check-quality-fixture.mjs";

await test("automation checks new and tracked records while excluding ignored, deleted, and frozen files", (t) => {
  const { cwd, git, run, write } = qualityCheckout(t, "automation");
  write("evidence/.gitignore", "*.json\n*.jsonc\n");
  write("evidence/local.json", '{"local":true}\n');
  write("deleted.json", '{"deleted":true}\n');
  git("add", "deleted.json");
  rmSync(join(cwd, "deleted.json"));
  const fork = "test/fixtures/fork-pack/scripts";
  const badSource = "// @ts-nocheck\ndebugger;\n";
  const frozen = [
    "local-package-install",
    "npm-command",
    "package-artifacts",
    "package-workspaces",
    "release-packages",
  ];
  for (const name of frozen) {
    write(`${fork}/${name}.mjs`, badSource);
  }
  git("add", "--force", ...frozen.map((name) => `${fork}/${name}.mjs`));
  run(0, "lint");
  run(0, "format:check");

  write("evidence/tracked.jsonc", '// maintained\n{"tracked":true}\n');
  git("add", "--force", "evidence/tracked.jsonc");
  write(".github/actions/new action.yml", "runs: {using: composite,steps: []}\n");
  const format = run(1, "format:check").log;
  assert.match(format, /evidence\/tracked\.jsonc/);
  assert.match(format, /\.github\/actions\/new action\.yml/);
  assert.doesNotMatch(format, /local\.json|deleted\.json/);

  write(`${fork}/upstream.mjs`, badSource);
  write("tools/new tool.mjs", badSource);
  const lint = run(1, "lint").log;
  assert.match(lint, /upstream\.mjs/);
  assert.match(lint, /tools\/new tool\.mjs/);
  assert.match(lint, /repo-policy(?:\/|\()ban-ts-comment/);
  assert.doesNotMatch(lint, /outside the lint selection/);
});

await test("lint rejects gitignored root and nested bulk suppression files", (t) => {
  const { run, write } = qualityCheckout(t);
  write(".gitignore", "oxlint-suppressions.json\n");
  write("packages/child/index.mjs", "export const value = 1;\n");
  run(0, "lint");
  write("oxlint-suppressions.json", "{}\n");
  write("packages/child/oxlint-suppressions.json", "{}\n");
  const log = run(1, "lint").log;
  assert.match(
    log,
    /Remove bulk Oxlint suppressions: oxlint-suppressions\.json, packages\/child\/oxlint-suppressions\.json/,
  );
});

await test("caller checks preserve nested lint/format configs and exclude nested git repositories", (t) => {
  const { cwd, git, run, write } = qualityCheckout(t);
  write(".oxlintrc.jsonc", '{ // root policy\n"rules": { "no-debugger": "error" }\n}\n');
  write(".oxfmtrc.jsonc", '{ // root style\n"singleQuote": false\n}\n');
  write("packages/child/.oxlintrc.jsonc", '{"rules":{"no-debugger":"off"}}\n');
  write("packages/child/.oxfmtrc.json", '{"singleQuote":true}\n');
  write("packages/child/index.mjs", "debugger;\nexport const value = 'child';\n");
  write("nested/index.mjs", "debugger;\nexport const nested = 'ignored';\n");
  git("-C", join(cwd, "nested"), "init", "--quiet");
  run(0, "lint");
  run(0, "format:check");

  write("packages/child/.oxlintrc.jsonc", '{"extends":["../../.oxlintrc.jsonc"]}\n');
  write("root.mjs", "debugger;\nexport const value = 'root';\n");
  const lint = run(1, "lint").log;
  assert.match(lint, /no-debugger/);
  assert.match(lint, /root\.mjs/);
  assert.match(lint, /packages\/child\/index\.mjs/);
  assert.doesNotMatch(lint, /nested\/index\.mjs/);
  const format = run(1, "format:check").log;
  assert.match(format, /root\.mjs/);
  assert.doesNotMatch(format, /packages\/child\/index\.mjs|nested\/index\.mjs/);
});

await test("caller lint handles CJS JSX, rejects ESM top-level return, and diagnoses broken source links", (t) => {
  const { git, link, run, write } = qualityCheckout(t);
  write("ok.ts", "export const ok: number = 1;\n");
  link("dangling-record", "./missing");
  git("add", "dangling-record");
  run(0, "lint");

  write("cjs.js", 'const note = "@ts-ignore in string";\nif (note.length === 0) {\n  return;\n}\n');
  write(
    "cjs.jsx",
    'const note = "@ts-ignore in string";\nif (note.length === 0) {\n  return <div />;\n}\n',
  );
  write("bad.mjs", 'const note = "@ts-ignore";\nreturn note;\n');
  write("block.ts", "/* explanation\n * @ts-ignore\n */\nexport const value = 1;\n");
  link("dangling.ts", "./missing");
  link("cycle.ts", "./cycle.ts");
  link("directory.ts", "./.git", "dir");
  git("add", "dangling.ts", "cycle.ts", "directory.ts");
  const { stderr } = run(1, "lint");
  assert.match(stderr, /block\.ts:2: repo-policy\/ban-ts-comment:/);
  assert.match(stderr, /bad\.mjs|Return statement/);
  assert.match(stderr, /dangling\.ts: missing symlink target/);
  assert.match(stderr, /cycle\.ts: missing symlink target/);
  assert.match(stderr, /directory\.ts: expected a regular file/);
  assert.doesNotMatch(stderr, /EISDIR|ELOOP|cjs\.jsx?/);
});
