import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, writeJson } from "./common.mjs";
import { assertHostProvidedPackages } from "./hosts.mjs";
import { probeModel } from "./probe-model.mjs";

export function checkResources(packageDir, { checkHostProvided = true } = {}) {
  const manifestPath = join(packageDir, "package.json");
  const manifest = readJson(manifestPath);
  if (checkHostProvided) {
    assertHostProvidedPackages(manifest, manifestPath);
  }
  for (const kind of ["extensions", "skills", "prompts", "themes"]) {
    const patterns = manifest.pi?.[kind] ?? [];
    const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    for (const pattern of patterns.filter((p) => !p.startsWith("!"))) {
      assert.ok(existsSync(join(packageDir, pattern)) || fs.globSync(pattern, { cwd: packageDir, exclude }).length > 0,
        `Missing packaged ${kind}: ${pattern}`);
    }
  }
}

export function probeCli(host, packageDir, directory, env) {
  mkdirSync(directory, { recursive: true });
  const observer = join(directory, "observe.ts");
  for (const file of ["observe.ts", "probe-model.mjs"]) {
    cpSync(fileURLToPath(new URL(file, import.meta.url)), join(directory, file));
  }
  const observation = join(directory, "observation.json");
  const args = [host.cli, "--offline", "--mode", "rpc", "-ne", "-ns", "-np", "-nc", "--no-themes", "--no-approve",
    "--no-session", "--model", `${probeModel.provider}/${probeModel.id}`, "-e", packageDir, "-e", observer];
  const result = spawnSync(process.execPath, args, {
    cwd: directory,
    env: { ...env, PI_COMPAT_OBSERVATION: observation, PI_COMPAT_PACKAGE_DIR: packageDir },
    encoding: "utf8",
    input: `${JSON.stringify({ id: "qualification", type: "prompt", message: "/compatibility-probe-internal" })}\n`,
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  writeFileSync(join(directory, "stdout.jsonl"), result.stdout ?? "");
  writeFileSync(join(directory, "stderr.log"), result.stderr ?? "");
  writeJson(join(directory, "command.json"), { executable: process.execPath, args, status: result.status, signal: result.signal });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr ?? "", /Extension package "/u, result.stderr);
  const events = result.stdout.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
  assert.deepEqual(events.filter((event) => event.type === "extension_error"), [], "Native extension lifecycle errors");
  assert.ok(events.some((event) => event.id === "qualification" && event.type === "response" && event.success === true), "Probe command did not complete");
  assert.ok(!events.some((event) => event.type === "agent_start"), "Fixture unexpectedly started a model turn");
  const observed = readJson(observation);
  assert.deepEqual(observed.selectedModel, probeModel, "Consumer probe selected a different model");
  assert.equal(realpathSync(observed.packageDir), realpathSync(host.packageDir));
  assert.equal(observed.version, host.version);
  assert.equal(observed.indexSha256, host.indexSha256);
  assert.equal(observed.cliSha256, host.cliSha256);
  return observed;
}
