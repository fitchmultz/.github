import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { aptSandbox } from "./fixtures/apt-install.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

await test("requires packages before touching APT", (t) => {
  const h = aptSandbox(t, { systemd: true });
  const result = h.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
  assert.deepEqual(h.events(), []);
});

await test("waits for active APT services before installing even if stopping the timers fails", (t) => {
  const h = aptSandbox(t, { systemd: true });
  writeTool(h.bin, "systemctl", `printf 'systemctl %s\\n' "$*" >> "${h.log}"\nexit 5`);
  const result = h.run("fd-find", "ripgrep");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(h.chromeSource), false);
  assert.deepEqual(h.events(), [
    "systemctl stop apt-daily.timer apt-daily-upgrade.timer",
    "systemd-run --property=After=apt-daily.service apt-daily-upgrade.service --wait /bin/true",
    "install -y fd-find ripgrep",
  ]);
});

for (const [name, installFailures, updateFailure, status, operations] of /** @type {const} */ ([
  ["installs against existing package lists", 0, false, 0, ["install"]],
  ["refreshes lists and retries once", 1, false, 0, ["install", "update", "install"]],
  ["returns the retry's install failure", 2, false, 100, ["install", "update", "install"]],
  ["does not retry after a failed refresh", 1, true, 101, ["install", "update"]],
])) {
  await test(name, (t) => {
    const h = aptSandbox(t, { installFailures, updateFailure });
    const result = h.run("zstd");
    assert.equal(result.status, status, result.stderr);
    if (installFailures > 0) {
      assert.match(result.stderr, /initial install failed/);
    }
    assert.deepEqual(
      h.events(),
      operations.map((operation) =>
        operation === "install" ? "install -y zstd" : "update --error-on=any",
      ),
    );
  });
}

await test("does not touch APT when all requested packages are installed, including duplicates", (t) => {
  const h = aptSandbox(t, { rooted: false, systemd: true });
  h.dpkgQuery(
    `[[ "$#" -eq 6 && "$1" == "-W" && "$2" == '-f=\${Status}\\n' && "$3" == "--" ]]
[[ "$4 $5 $6" == "fd-find ripgrep fd-find" ]]
printf '%s\\n' 'install ok installed' 'install ok installed'`,
  );
  const result = h.run("fd-find", "ripgrep", "fd-find");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(h.events(), []);
});

for (const [name, probe] of /** @type {const} */ ([
  ["the second package is missing", "echo 'install ok installed'; exit 1"],
  [
    "the second package only has configuration files",
    "printf '%s\\n' 'install ok installed' 'deinstall ok config-files'",
  ],
  ["the status query returns no package records", ":"],
])) {
  await test(`installs when ${name}`, (t) => {
    const h = aptSandbox(t, { rooted: false });
    h.dpkgQuery(`case "\${*:4}" in
  fd-find) echo 'install ok installed' ;;
  "fd-find zstd") ${probe} ;;
  *) exit 99 ;;
esac`);
    const result = h.run("fd-find", "zstd");
    assert.equal(result.status, 0, result.stderr);
    assert.ok(h.events().includes("install -y fd-find zstd"));
  });
}

for (const args of [
  ["--no-install-recommends", "zstd"],
  ["zstd", "zstd=1.5.5+dfsg2-2build1"],
  ["local.deb"],
  ["Ripgrep"],
]) {
  await test(`does not skip explicit APT request: ${args.join(" ")}`, (t) => {
    const h = aptSandbox(t, { rooted: false });
    h.env["LC_ALL"] = "en_US.UTF-8";
    h.dpkgQuery("echo 'install ok installed'");
    const result = h.run(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(h.events().includes(`install -y ${args.join(" ")}`));
  });
}

await test("honors an explicit lock root even when host packages are installed", (t) => {
  const h = aptSandbox(t);
  h.dpkgQuery("echo 'install ok installed'");
  const result = h.run("zstd");
  assert.equal(result.status, 0, result.stderr);
  assert.ok(h.events().includes("install -y zstd"));
});
