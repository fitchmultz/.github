import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { dnsSandbox } from "./fixtures/setup-linux-dns.mjs";
import { blockingTool, interruptShell } from "./fixtures/shell-interrupt.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

await test("creates a readable resolver drop-in even under umask 077", (t) => {
  const h = dnsSandbox(t);
  const result = h.runWithUmask("077");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(h.dropinDir).mode & 0o777, 0o755);
  assert.equal(statSync(h.dropin).mode & 0o777, 0o644);
});

await test("replaces a symlinked resolver drop-in without following it into a directory", (t) => {
  const h = dnsSandbox(t);
  const target = join(h.root, "external-dir");
  mkdirSync(target);
  mkdirSync(h.dropinDir, { recursive: true });
  symlinkSync(target, h.dropin);

  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(lstatSync(h.dropin).isFile());
  assert.equal(statSync(h.dropin).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(target), []);
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
});

await test("leaves a conflicting directory intact without restarting the resolver", (t) => {
  const h = dnsSandbox(t);
  mkdirSync(h.dropin, { recursive: true });
  const marker = join(h.dropin, "keep");
  writeFileSync(marker, "owned by the runner");

  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to replace directory/);
  assert.equal(readFileSync(marker, "utf8"), "owned by the runner");
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
  assert.deepEqual(h.calls(), []);
});

await test(
  "reaps the interrupted writer without publishing its drop-in",
  { timeout: 10_000 },
  async (t) => {
    const h = dnsSandbox(t);
    writeTool(h.bin, "chmod", `[ -f "$3" ]\n${blockingTool}`);
    await interruptShell(t, h.spawnRun(), "SIGTERM", 143);
    assert.deepEqual(readdirSync(h.dropinDir), []);
    assert.deepEqual(h.calls(), []);
  },
);
