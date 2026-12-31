import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import record from "../.fitchhub/standards-record.json" with { type: "json" };

await test("the size gate honors mixed-case Git attributes but still checks ordinary files", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "size-"));
  const cwd = root.path;
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, ".gitattributes"), "generated.sh linguist-generated=tRuE\n");
  const content = "# padding\n".repeat(601);
  writeFileSync(join(cwd, "generated.sh"), content);
  writeFileSync(join(cwd, "owned.sh"), content);
  const script = fileURLToPath(new URL("../tools/check-size.sh", import.meta.url));
  const result = spawnSync("sh", [script], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /owned\.sh: .*601 lines/);
  assert.doesNotMatch(result.stderr, /generated\.sh/);
});

await test("standard URLs must use the schema's literal https:// prefix", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "waivers-"));
  const script = fileURLToPath(new URL("../tools/check-waivers.mjs", import.meta.url));
  const file = join(root.path, "record.json");
  writeFileSync(file, JSON.stringify({ ...record, $schema: "https:example.com" }));
  const result = spawnSync(process.execPath, [script, "--file", file], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /record\.\$schema: must be a valid https:\/\/ URL/);
});

await test("workflow waivers require a tracked file and delegated decisions need a reference", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "waivers-"));
  const cwd = root.path;
  const scope = ".github/workflows/release.yml";
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  writeFileSync(join(cwd, scope), "on: push\n");
  execFileSync("git", ["add", scope], { cwd });
  const script = fileURLToPath(new URL("../tools/check-waivers.mjs", import.meta.url));
  const file = join(cwd, "record.json");
  /** @param {Record<string, unknown>} changes */
  function validate(changes) {
    const waiver = {
      id: "example",
      rule: "agent-baseline/workflow-pin",
      scope,
      approvedBy: "owner",
      decidedBy: "delegate",
      decisionRef: "example-1",
      approvedAt: "2026-12-31",
      reason: "Fixture blocker",
      compensatingCheck: "Fixture proof",
      removalCommand: "exit 1",
      ...changes,
    };
    writeFileSync(file, JSON.stringify({ ...record, waivers: [waiver] }));
    return spawnSync(process.execPath, [script, "--file", file, "--probe"], {
      cwd,
      encoding: "utf8",
    });
  }
  const valid = validate({});
  assert.equal(valid.status, 0, valid.stderr);
  for (const scopeValue of [".", ".github/workflows", ".github/workflows/missing.yml"]) {
    assert.match(
      validate({ scope: scopeValue }).stderr,
      /requires an exact|not a Git-tracked workflow/,
    );
  }
  assert.match(validate({ decisionRef: undefined }).stderr, /required when decidedBy is present/);
  assert.match(validate({ removalCommand: "exit 2" }).stderr, /broken removalCommand exited 2/);
  assert.match(validate({ removalCommand: "kill -TERM $$" }).stderr, /terminated by SIGTERM/);
});
