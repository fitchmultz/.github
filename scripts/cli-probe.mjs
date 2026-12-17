import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readArray, readObject, readRecord, string, writeJson } from "./common.mjs";
import { assertHostProvidedPackages } from "./hosts.mjs";
import { probeModel } from "./observer/probe-model.mjs";

// When spawn fails Node can omit the pipes despite the string overload.
/** @param {string | null | undefined} text */
const output = (text) => text ?? "";
/** @param {string} packageDir */
export function checkResources(packageDir) {
  const manifestPath = join(packageDir, "package.json");
  const manifest = readObject(manifestPath);
  assertHostProvidedPackages(manifest, manifestPath);
  for (const kind of ["extensions", "skills", "prompts", "themes"]) {
    const patterns = readArray(readRecord(manifest.pi ?? {})[kind] ?? []).map((pattern) =>
      string(pattern),
    );
    const exclude = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    for (const pattern of patterns.filter((p) => !p.startsWith("!"))) {
      assert.ok(
        existsSync(join(packageDir, pattern)) ||
          fs.globSync(pattern, { cwd: packageDir, exclude }).length > 0,
        `Missing packaged ${kind}: ${pattern}`,
      );
    }
  }
}

/** @param {import("./hosts.mjs").HostIdentity} host @param {string} packageDir @param {string} directory @param {NodeJS.ProcessEnv} env */
export function probeCli(host, packageDir, directory, env) {
  mkdirSync(directory, { recursive: true });
  const observer = join(directory, "observe.ts");
  for (const file of ["observe.ts", "probe-model.mjs"]) {
    cpSync(fileURLToPath(new URL(`observer/${file}`, import.meta.url)), join(directory, file));
  }
  const observation = join(directory, "observation.json");
  const args = [
    host.cli,
    "--offline",
    "--mode",
    "rpc",
    "-ne",
    "-ns",
    "-np",
    "-nc",
    "--no-themes",
    "--no-approve",
    "--no-session",
    "--model",
    `${probeModel.provider}/${probeModel.id}`,
    "-e",
    packageDir,
    "-e",
    observer,
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: directory,
    env: { ...env, PI_COMPAT_OBSERVATION: observation, PI_COMPAT_PACKAGE_DIR: packageDir },
    encoding: "utf8",
    input: `${JSON.stringify({ id: "qualification", type: "prompt", message: "/compatibility-probe-internal" })}\n`,
    timeout: 45_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  writeFileSync(join(directory, "stdout.jsonl"), output(result.stdout));
  writeFileSync(join(directory, "stderr.log"), output(result.stderr));
  writeJson(join(directory, "command.json"), {
    executable: process.execPath,
    args,
    status: result.status,
    signal: result.signal,
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, result.stderr);
  const events = result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => readRecord(JSON.parse(line)));
  assert.deepEqual(
    events.filter((event) => event.type === "extension_error"),
    [],
    "Native extension lifecycle errors",
  );
  assert.ok(
    events.some(
      (event) =>
        event.id === "qualification" && event.type === "response" && event.success === true,
    ),
    "Probe command did not complete",
  );
  assert.ok(
    !events.some((event) => event.type === "agent_start"),
    "Fixture unexpectedly started a model turn",
  );
  const observed = readObject(observation);
  assert.deepEqual(observed.selectedModel, probeModel, "Consumer probe selected a different model");
  assert.ok(
    realpathSync(string(observed.packageDir)) === realpathSync(host.packageDir),
    "Consumer probe loaded a different package directory",
  );
  assert.equal(observed.version, host.version);
  assert.equal(observed.indexSha256, host.indexSha256);
  assert.equal(observed.cliSha256, host.cliSha256);
  return observed;
}

/** @param {unknown} observation @param {string} key */
export function resourceNames(observation, key) {
  return readArray(readRecord(observation)[key])
    .map((value) => (typeof value === "string" ? value : string(readRecord(value).name)))
    .sort();
}
