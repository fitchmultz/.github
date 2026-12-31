import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { baselineCheckout, baselineLink, hermeticEnv } from "./fixtures/baseline-fixture.mjs";

await test("baseline checks nested Cargo workspaces once with Ruff and enforces workspace lints", (t) => {
  const { cwd, track, run } = baselineCheckout(t);
  track("AGENTS.md", baselineLink);
  const workspace =
    '[workspace]\nmembers = ["lib"]\nresolver = "2"\n[workspace.lints.rust]\nunsafe_code = "forbid"\n';
  track("native/Cargo.toml", workspace);
  const manifest = '[package]\nname = "example"\nversion = "0.1.0"\nedition = "2021"\n';
  track("native/lib/Cargo.toml", `${manifest}[lints]\nworkspace = true\n`);
  track("native/lib/src/lib.rs", "pub fn example() { let unused = 1; }\n");
  execFileSync("cargo", ["generate-lockfile", "--offline"], {
    cwd: join(cwd, "native"),
    env: hermeticEnv(),
  });
  execFileSync("git", ["add", "native/Cargo.lock"], { cwd });
  track("tools/unused.py", "import sys\n");
  track("tools/format.py", "value=1\n");

  const both = run(1);
  assert.match(both, /cargo fmt/);
  assert.match(both, /unused variable/);
  assert.match(both, /F401/);
  assert.match(both, /would be reformatted/i);

  track("native/lib/src/lib.rs", "pub fn example() {}\n");
  track("tools/unused.py", 'import sys\n\nsys.stdout.write("ok")\n');
  track("tools/format.py", "value = 1\n");
  for (const badLints of ["", '[lints.rust]\nunsafe_code = "allow"\n']) {
    track("native/lib/Cargo.toml", manifest + badLints);
    assert.match(run(1), /native\/lib\/Cargo\.toml: set \[lints\] workspace = true/);
  }
  track("native/lib/Cargo.toml", `lints = { workspace = true }\n${manifest}`);
  track("native/Cargo.toml", `${workspace}[workspace.lints.cargo]\nnonexistent_lint = "deny"\n`);
  assert.match(run(1), /warnings are denied by `build.warnings`/);

  track("native/Cargo.toml", workspace);
  const log = run(0);
  assert.deepEqual(log.match(/^\$ cargo fmt .*$/gm), ["$ cargo fmt --all --check"]);
  assert.deepEqual(log.match(/^\$ cargo clippy .*$/gm), [
    "$ cargo clippy --locked --workspace --all-targets -- -D warnings",
  ]);
});
