import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { dnsSandbox } from "./fixtures/setup-linux-dns.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

for (const resolver of /** @type {const} */ (["absent", "inactive"])) {
  await test(`leaves DNS alone when systemd-resolved is ${resolver}`, (t) => {
    const h = dnsSandbox(t, { resolver, noResolvectl: true });
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(h.dropinDir), false);
  });
}

for (const [name, options, status, error] of /** @type {const} */ ([
  ["resolvectl is missing", { noResolvectl: true }, 1, /resolvectl is required/],
  ["domain discovery fails", { domainFailure: true }, 7, /resolver unavailable/],
])) {
  await test(`reports a DNS setup failure without changing config when ${name}`, (t) => {
    const h = dnsSandbox(t, options);
    const result = h.run();
    assert.equal(result.status, status);
    assert.match(result.stderr, error);
    assert.equal(existsSync(h.dropinDir), false);
  });
}

await test("aborts without writing config when catch-all domain parsing fails", (t) => {
  const h = dnsSandbox(t);
  writeTool(h.bin, "awk", "echo 'awk: fatal parse error' >&2\nexit 2");
  const result = h.run();
  assert.equal(result.status, 2);
  assert.match(result.stderr, /awk: fatal parse error/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.deepEqual(h.calls(), []);
});

for (const [name, domainOutput, catchall] of /** @type {const} */ ([
  [
    "not a link catch-all",
    "Global: ~.\n        ~.\nLink 2 (eth0): ~.example.com\nOther:\n        ~.\n",
    false,
  ],
  ["inline link catch-all", "Global:\nLink 2 (eth0): ~. internal.cloudapp.net\n", true],
  ["wrapped link catch-all", "Global:\nLink 2 (eth0): internal.cloudapp.net\n        ~.\n", true],
])) {
  await test(`configures parallel DNS for ${name}`, (t) => {
    const h = dnsSandbox(t, { domainOutput });
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    const config = readFileSync(h.dropin, "utf8");
    assert.match(config, /^\[Resolve\]$/m);
    assert.match(config, /^DNS=1\.1\.1\.1 1\.0\.0\.1 9\.9\.9\.9$/m);
    assert.equal(/^Domains=~\.$/m.test(config), catchall);
    assert.deepEqual(h.calls(), [
      "restart systemd-resolved",
      "flush-caches",
      "query archive.ubuntu.com security.ubuntu.com",
    ]);
  });
}

await test("probes explicit hosts as operands despite a cache flush failure, and reports lookup failures", (t) => {
  const h = dnsSandbox(t, { flushFailure: true, queryFailure: true });
  const result = h.run("--type=TXT", "example.com");
  assert.equal(result.status, 8);
  assert.match(result.stderr, /DNS lookup failed/);
  assert.ok(h.calls().includes("query -- --type=TXT example.com"));
});
