import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempDisposableSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import record from "../.fitchhub/standards-record.json" with { type: "json" };

const sizeScript = fileURLToPath(new URL("../tools/check-size.sh", import.meta.url));
const waiverScript = fileURLToPath(new URL("../tools/check-waivers.mjs", import.meta.url));

await test("the size gate honors mixed-case Git attributes and still checks ordinary files", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "size-"));
  const cwd = root.path;
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, ".gitattributes"), "generated.sh linguist-generated=tRuE\n");
  const content = "# padding\n".repeat(601);
  writeFileSync(join(cwd, "generated.sh"), content);
  writeFileSync(join(cwd, "owned.sh"), content);
  const result = spawnSync("sh", [sizeScript], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /owned\.sh: .*601 lines/);
  assert.doesNotMatch(result.stderr, /generated\.sh/);
});

await test("waivers enforce https URLs, workflow scopes, decision refs, and probe exits", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "waivers-"));
  const cwd = root.path;
  const scope = ".github/workflows/release.yml";
  execFileSync("git", ["init", "-q"], { cwd });
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  writeFileSync(join(cwd, scope), "on: push\n");
  execFileSync("git", ["add", scope], { cwd });

  const file = join(cwd, "record.json");
  /** @param {string} id @param {Record<string, unknown>} [overrides] */
  const waiver = (id, overrides = {}) => ({
    id,
    rule: "agent-baseline/workflow-pin",
    scope,
    approvedBy: "owner",
    decidedBy: "delegate",
    decisionRef: "example-1",
    approvedAt: "2026-12-31",
    reason: "Fixture blocker",
    compensatingCheck: "Fixture proof",
    expiresOn: "2027-01-01",
    ...overrides,
  });
  /** @param {Record<string, unknown>} doc */
  const run = (doc) => {
    writeFileSync(file, JSON.stringify(doc));
    return spawnSync(
      process.execPath,
      [waiverScript, "--file", file, "--today", "2026-12-31", "--probe"],
      { cwd, encoding: "utf8" },
    );
  };

  const valid = run({
    ...record,
    waivers: [waiver("valid", { expiresOn: undefined, removalCommand: "exit 1" })],
  });
  assert.equal(valid.status, 0, valid.stderr);

  const invalid = run({
    ...record,
    $schema: "https:example.com",
    waivers: [
      waiver("dir", { scope: ".github/workflows" }),
      waiver("missing", { scope: ".github/workflows/missing.yml" }),
      waiver("no-ref", { decisionRef: undefined }),
      waiver("bad-exit", { removalCommand: "exit 2" }),
      waiver("sigterm", { removalCommand: "kill -TERM $$" }),
    ],
  });
  assert.equal(invalid.status, 1);
  for (const pattern of [
    /record\.\$schema: must be a valid https:\/\/ URL/,
    /waivers\[0\]\.scope: .*requires an exact/,
    /Waiver missing is stale\/orphaned: .*not a Git-tracked workflow/,
    /waivers\[2\]\.decisionRef: required when decidedBy is present/,
    /Waiver bad-exit: broken removalCommand exited 2/,
    /Waiver sigterm: broken removalCommand was terminated by SIGTERM/,
  ]) {
    assert.match(invalid.stderr, pattern);
  }
});
