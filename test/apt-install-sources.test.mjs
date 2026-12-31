import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { aptSandbox } from "./fixtures/apt-install.mjs";

for (const initial of ["missing", "empty"]) {
  await test(`restores the ${initial} hosted Ubuntu archive`, (t) => {
    const h = aptSandbox(t, { hosted: true });
    if (initial === "empty") {
      writeFileSync(h.ubuntuSource, "");
    } else {
      const distroFile = join(h.fs, "usr/lib/os-release");
      mkdirSync(dirname(distroFile), { recursive: true });
      renameSync(h.osRelease, distroFile);
      writeFileSync(distroFile, "ID='ubuntu'\nVERSION_CODENAME='resolute'");
    }

    const result = h.run("zstd");
    assert.equal(result.status, 0, result.stderr);
    const sources = readFileSync(h.ubuntuSource, "utf8");
    assert.match(sources, /^URIs: https:\/\/archive\.ubuntu\.com\/ubuntu\/$/m);
    assert.match(sources, /^Suites: resolute resolute-updates resolute-backports$/m);
    assert.match(sources, /^URIs: https:\/\/security\.ubuntu\.com\/ubuntu\/$/m);
    assert.match(sources, /^Suites: resolute-security$/m);
    assert.equal(
      sources.match(/^Signed-By: \/usr\/share\/keyrings\/ubuntu-archive-keyring\.gpg$/gm)?.length,
      2,
    );
  });
}

for (const [name, hosted, initial] of /** @type {const} */ ([
  ["a healthy hosted archive", true, "URIs: mirror+file:/etc/apt/apt-mirrors.txt\n"],
  ["an empty self-hosted archive", false, ""],
])) {
  await test(`leaves ${name} intact`, (t) => {
    const h = aptSandbox(t, { hosted });
    writeFileSync(h.ubuntuSource, initial);
    const result = h.run("zstd");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(h.ubuntuSource, "utf8"), initial);
  });
}

for (const [name, distro, codename, arch] of /** @type {const} */ ([
  ["non-Ubuntu", "debian", "trixie", "amd64"],
  ["unknown codename", "ubuntu", "Resolute", "amd64"],
  ["missing distribution metadata", "", "", "amd64"],
  ["non-amd64", "ubuntu", "resolute", "arm64"],
])) {
  await test(`leaves ${name} runners unchanged when the archive is missing`, (t) => {
    const h = aptSandbox(t, { hosted: true, arch });
    h.env["LC_ALL"] = "en_US.UTF-8";
    if (distro === "") {
      rmSync(h.osRelease);
    } else {
      writeFileSync(h.osRelease, `ID=${distro}\nVERSION_CODENAME=${codename}\n`);
    }
    const result = h.run("zstd");
    assert.equal(result.status, 1);
    assert.doesNotMatch(result.stderr, /unbound variable/i);
    assert.match(result.stderr, /Cannot restore the Ubuntu archive/);
    assert.equal(existsSync(h.ubuntuSource), false);
    assert.deepEqual(h.events(), []);
  });
}

await test("treats os-release as data rather than sourcing it", (t) => {
  const h = aptSandbox(t, { hosted: true });
  const marker = join(h.root, "executed");
  writeFileSync(h.osRelease, `ID=ubuntu\nVERSION_CODENAME=$(touch "${marker}")\n`);
  const result = h.run("zstd");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(h.ubuntuSource), false);
});

await test("replaces a symlinked source without writing into its target directory", (t) => {
  const h = aptSandbox(t, { hosted: true });
  const target = join(h.root, "external-dir");
  mkdirSync(target);
  chmodSync(h.sourcesDir, 0o700);
  symlinkSync(target, h.ubuntuSource);

  const result = h.runWithUmask("077", "zstd");
  assert.equal(result.status, 0, result.stderr);
  const installed = lstatSync(h.ubuntuSource);
  assert.ok(installed.isFile());
  assert.equal(installed.mode & 0o777, 0o644);
  assert.equal(statSync(h.sourcesDir).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(target), []);
  assert.deepEqual(readdirSync(h.sourcesDir), ["ubuntu.sources"]);
});

await test("refuses to replace an actual source directory and leaves no staged file", (t) => {
  const h = aptSandbox(t, { hosted: true });
  mkdirSync(h.ubuntuSource);
  const marker = join(h.ubuntuSource, "keep");
  writeFileSync(marker, "owned by the runner");

  const result = h.run("zstd");
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Refusing to replace directory/);
  assert.equal(readFileSync(marker, "utf8"), "owned by the runner");
  assert.deepEqual(readdirSync(h.sourcesDir), ["ubuntu.sources"]);
  assert.deepEqual(h.events(), []);
});
