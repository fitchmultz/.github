import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../scripts/setup-linux-dns.sh", import.meta.url));

/** @param {string} targetDir @param {readonly string[]} tools */
function populateSysBin(targetDir, tools) {
  mkdirSync(targetDir, { recursive: true });
  for (const name of tools) {
    const found = ["/usr/bin", "/bin"]
      .map((dir) => join(dir, name))
      .find((candidate) => existsSync(candidate));
    assert.ok(found !== undefined, `required system tool missing: ${name}`);
    symlinkSync(found, join(targetDir, name));
  }
}

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   active?: boolean,
 *   domainOutput?: string,
 *   domainStatus?: number,
 *   domainStderr?: string,
 *   includeSystemctl?: boolean,
 *   includeResolvectl?: boolean,
 * }} [options]
 */
function harness(
  t,
  {
    active = true,
    domainOutput = "Global:\nLink 2 (eth0):\n",
    domainStatus = 0,
    domainStderr = "",
    includeSystemctl = true,
    includeResolvectl = true,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-linux-dns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const sysbin = join(root, "sysbin");
  const etc = join(root, "etc");
  const log = join(root, "calls.log");
  mkdirSync(bin, { recursive: true });
  populateSysBin(sysbin, [
    "awk",
    "bash",
    "cat",
    "chmod",
    "env",
    "install",
    "mktemp",
    "mv",
    "rm",
    "tee",
    "test",
  ]);

  /** @param {string} name @param {string} body */
  const writeTool = (name, body) => {
    const target = join(bin, name);
    writeFileSync(target, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
    chmodSync(target, 0o755);
  };

  writeTool(
    "sudo",
    `mapped=()
for arg in "$@"; do
  mapped+=("\${arg/#\\/etc\\//${etc}/}")
done
printf 'sudo %s\\n' "\${mapped[*]}" >> "${log}"
exec "\${mapped[@]}"`,
  );
  if (process.platform === "darwin") {
    writeTool(
      "mv",
      `if [ "\${1:-}" = "-fT" ] && [ "\${2:-}" = "--" ] && [ "$#" -eq 4 ]; then
  exec "${process.execPath}" -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' -- "$3" "$4"
fi
exec "${join(sysbin, "mv")}" "$@"`,
    );
  }

  if (includeSystemctl) {
    writeTool(
      "systemctl",
      `printf 'systemctl %s\\n' "$*" >> "${log}"
if [ "\${1:-}" = "is-active" ]; then
  ${active ? "exit 0" : "exit 3"}
fi`,
    );
  }

  if (includeResolvectl) {
    const domainFile = join(root, "domain.out");
    const domainErrFile = join(root, "domain.err");
    writeFileSync(domainFile, domainOutput);
    writeFileSync(domainErrFile, domainStderr);
    writeTool(
      "resolvectl",
      `printf 'resolvectl %s\\n' "$*" >> "${log}"
if [ "\${1:-}" = "domain" ]; then
  cat "${domainFile}"
  cat "${domainErrFile}" >&2
  exit ${domainStatus}
fi`,
    );
  }

  const env = { PATH: `${bin}:${sysbin}`, HOME: root };

  /** @param {...string} args */
  const run = (...args) =>
    spawnSync("bash", [script, ...args], {
      encoding: "utf8",
      env,
    });

  /** @param {string} mask @param {...string} args */
  const runWithUmask = (mask, ...args) =>
    spawnSync("bash", ["-c", 'umask "$1"; shift; exec bash "$@"', "_", mask, script, ...args], {
      encoding: "utf8",
      env,
    });

  const dropinDir = join(etc, "systemd/resolved.conf.d");
  const dropin = join(dropinDir, "ci-dns.conf");

  /** @param {readonly string[]} calls @param {string} queryCall */
  const assertExactWriteSequence = (calls, queryCall) => {
    const teeCall = calls[4];
    assert.ok(teeCall !== undefined, `expected tee call in: ${calls.join("\n")}`);
    const prefix = "sudo tee -- ";
    assert.ok(teeCall.startsWith(prefix), `unexpected tee call: ${teeCall}`);
    const stagedPath = teeCall.slice(prefix.length);
    assert.equal(dirname(stagedPath), dropinDir);
    assert.match(stagedPath.slice(dropinDir.length + 1), /^ci-dns\.conf\.[^/]+$/);
    assert.deepEqual(calls, [
      "systemctl is-active --quiet systemd-resolved",
      "resolvectl domain",
      `sudo install -d -m 0755 ${dropinDir}`,
      `sudo mktemp ${dropinDir}/ci-dns.conf.XXXXXX`,
      `sudo tee -- ${stagedPath}`,
      `sudo chmod -- 0644 ${stagedPath}`,
      `sudo test -d ${dropin}`,
      `sudo mv -fT -- ${stagedPath} ${dropin}`,
      "sudo systemctl restart systemd-resolved",
      "systemctl restart systemd-resolved",
      "sudo resolvectl flush-caches",
      "resolvectl flush-caches",
      queryCall,
    ]);
  };

  return {
    root,
    run,
    runWithUmask,
    dropinDir,
    dropin,
    assertExactWriteSequence,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

await test("no-ops cleanly when systemctl is missing", (t) => {
  const h = harness(t, { includeSystemctl: false });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.dropin), false);
  assert.deepEqual(h.calls(), []);
});

await test("no-ops cleanly when systemd-resolved is not active", (t) => {
  const h = harness(t, { active: false });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.dropin), false);
  assert.deepEqual(h.calls(), ["systemctl is-active --quiet systemd-resolved"]);
});

await test("fails before writing config when resolvectl is missing", (t) => {
  const h = harness(t, { includeResolvectl: false });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /resolvectl/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.deepEqual(h.calls(), ["systemctl is-active --quiet systemd-resolved"]);
});

await test("fails without swallowing stderr or writing config when resolvectl domain fails", (t) => {
  const h = harness(t, {
    domainStatus: 1,
    domainStderr: "Failed to get domain: resolver unavailable\n",
  });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Failed to get domain: resolver unavailable/);
  assert.equal(existsSync(h.dropinDir), false);
  assert.deepEqual(h.calls(), [
    "systemctl is-active --quiet systemd-resolved",
    "resolvectl domain",
  ]);
});

await test("writes parallel global DNS without Domains=~. when no link carries a catch-all routing domain", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): reddog.microsoft.com\n" });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  h.assertExactWriteSequence(h.calls(), "resolvectl query archive.ubuntu.com security.ubuntu.com");
});

await test("excludes Global: ~. and wrapped Global catch-all domains from link detection", (t) => {
  for (const domainOutput of [
    "Global: ~.\nLink 2 (eth0): reddog.microsoft.com\n",
    "Global: example.org\n        ~.\nLink 2 (eth0): reddog.microsoft.com\n",
  ]) {
    const h = harness(t, { domainOutput });
    const result = h.run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
    h.assertExactWriteSequence(
      h.calls(),
      "resolvectl query archive.ubuntu.com security.ubuntu.com",
    );
  }
});

await test("excludes specific routing domains like ~.example.com from catch-all detection", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): ~.example.com\n" });
  const result = h.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  h.assertExactWriteSequence(h.calls(), "resolvectl query archive.ubuntu.com security.ubuntu.com");
});

await test("matches Domains=~. when a link carries a catch-all routing domain and passes -- to explicit query", (t) => {
  const h = harness(t, { domainOutput: "Global:\nLink 2 (eth0): ~. internal.cloudapp.net\n" });
  const result = h.run("archive.ubuntu.com");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(h.dropin, "utf8"),
    "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\nDomains=~.\n",
  );
  h.assertExactWriteSequence(h.calls(), "resolvectl query -- archive.ubuntu.com");
});

await test("detects ~. on wrapped continuation lines inside a Link section", (t) => {
  const h = harness(t, {
    domainOutput:
      "Global:\nLink 2 (eth0): internal.cloudapp.net\n               ~. corp.example.com\n",
  });
  const result = h.run("archive.ubuntu.com", "security.ubuntu.com");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(h.dropin, "utf8"),
    "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\nDomains=~.\n",
  );
  h.assertExactWriteSequence(
    h.calls(),
    "resolvectl query -- archive.ubuntu.com security.ubuntu.com",
  );
});

await test("enforces 0755 dir and 0644 file permissions under umask 077 and replaces symlinks without following", (t) => {
  const fresh = harness(t);
  const freshResult = fresh.runWithUmask("077");
  assert.equal(freshResult.status, 0, freshResult.stderr);
  assert.equal(statSync(fresh.dropinDir).mode & 0o777, 0o755);
  assert.equal(statSync(fresh.dropin).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(fresh.dropinDir), ["ci-dns.conf"]);

  const symlinked = harness(t);
  const victim = join(symlinked.root, "victim.conf");
  writeFileSync(victim, "untouched\n");
  mkdirSync(symlinked.dropinDir, { recursive: true, mode: 0o700 });
  symlinkSync(victim, symlinked.dropin);
  const symlinkResult = symlinked.runWithUmask("077");
  assert.equal(symlinkResult.status, 0, symlinkResult.stderr);
  assert.equal(lstatSync(symlinked.dropin).isSymbolicLink(), false);
  assert.equal(lstatSync(symlinked.dropin).isFile(), true);
  assert.equal(statSync(symlinked.dropin).mode & 0o777, 0o644);
  assert.equal(readFileSync(victim, "utf8"), "untouched\n");
  assert.deepEqual(readdirSync(symlinked.dropinDir), ["ci-dns.conf"]);
});

await test("replaces a symlink pointing to an external directory without moving files into it", (t) => {
  const h = harness(t);
  const externalDir = join(h.root, "external-dir");
  mkdirSync(externalDir, { recursive: true });
  mkdirSync(h.dropinDir, { recursive: true, mode: 0o700 });
  symlinkSync(externalDir, h.dropin);

  const result = h.runWithUmask("077");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(lstatSync(h.dropin).isSymbolicLink(), false);
  assert.equal(lstatSync(h.dropin).isFile(), true);
  assert.equal(statSync(h.dropin).mode & 0o777, 0o644);
  assert.equal(readFileSync(h.dropin, "utf8"), "[Resolve]\nDNS=1.1.1.1 1.0.0.1 9.9.9.9\n");
  assert.deepEqual(readdirSync(externalDir), []);
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
});

await test("refuses to replace a real directory at ci-dns.conf and cleans up the staged temp file", (t) => {
  const h = harness(t);
  mkdirSync(h.dropin, { recursive: true });

  const result = h.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to replace directory/);
  assert.equal(lstatSync(h.dropin).isDirectory(), true);
  assert.deepEqual(readdirSync(h.dropin), []);
  assert.deepEqual(readdirSync(h.dropinDir), ["ci-dns.conf"]);
  assert.equal(
    h.calls().some((line) => line.includes("systemctl restart")),
    false,
  );
});
