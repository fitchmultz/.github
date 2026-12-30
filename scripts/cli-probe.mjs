import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isOutsideDirectory,
  readArray,
  readObject,
  readRecord,
  string,
  writeJson,
} from "./common.mjs";
import { assertHostProvidedPackages } from "./hosts.mjs";
import { probeModel } from "./observer/probe-model.mjs";

const PROBE_TIMEOUT_MS = 45_000;

// When spawn fails Node can omit the pipes despite the string overload.
/** @param {string | null | undefined} text */
const output = (text) => text ?? "";
/** @param {string} packageDir */
export function checkResources(packageDir) {
  const root = resolve(packageDir);
  const manifestPath = join(root, "package.json");
  const manifest = readObject(manifestPath);
  assertHostProvidedPackages(manifest, manifestPath);
  for (const kind of ["extensions", "skills", "prompts", "themes"]) {
    const patterns = readArray(readRecord(manifest.pi ?? {})[kind] ?? []).map((pattern) =>
      string(pattern),
    );
    const bangPatterns = patterns
      .filter((pattern) => pattern.startsWith("!"))
      .map((pattern) => pattern.slice(1));
    const globExcludes = bangPatterns.filter((pattern) => /[?*]/.test(pattern));
    const bangExactExcludes = new Set(
      bangPatterns
        .filter((pattern) => !/[?*]/.test(pattern) && pattern !== "")
        .map((pattern) => resolve(root, pattern)),
    );
    const forceExcludes = new Set(
      patterns
        .filter((pattern) => pattern.startsWith("-") && pattern.length > 1)
        .map((pattern) => resolve(root, pattern.slice(1))),
    );
    for (const pattern of patterns) {
      if (pattern.startsWith("!") || pattern.startsWith("-")) {
        continue;
      }
      const forceInclude = pattern.startsWith("+");
      const target = forceInclude ? pattern.slice(1) : pattern;
      assert.ok(target !== "", `Missing packaged ${kind}: ${pattern}`);
      if (!forceInclude && /[?*]/.test(target)) {
        const rawMatches = fs
          .globSync(target, { cwd: root, exclude: globExcludes })
          .map((match) => resolve(root, match));
        for (const resolved of rawMatches) {
          assert.ok(
            !isOutsideDirectory(root, resolved),
            `Packaged ${kind} escapes package directory: ${pattern}`,
          );
        }
        const matches = rawMatches.filter(
          (resolved) => !bangExactExcludes.has(resolved) && !forceExcludes.has(resolved),
        );
        assert.ok(matches.length > 0, `Missing packaged ${kind}: ${pattern}`);
        continue;
      }
      const resolved = resolve(root, target);
      assert.ok(
        !isOutsideDirectory(root, resolved),
        `Packaged ${kind} escapes package directory: ${pattern}`,
      );
      const relPosix = relative(root, resolved).split(sep).join("/");
      const excluded =
        forceExcludes.has(resolved) ||
        (!forceInclude &&
          (bangExactExcludes.has(resolved) ||
            globExcludes.some((excludePattern) => matchesGlob(relPosix, excludePattern))));
      assert.ok(existsSync(resolved) && !excluded, `Missing packaged ${kind}: ${pattern}`);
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
  rmSync(observation, { force: true });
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
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024,
  });
  const stdoutFile = join(directory, "stdout.jsonl");
  const stdout = output(result.stdout);
  const stderr = output(result.stderr);
  writeFileSync(stdoutFile, stdout);
  writeFileSync(join(directory, "stderr.log"), stderr);
  const spawnError =
    result.error === undefined
      ? undefined
      : {
          message: result.error.message,
          ...("code" in result.error && result.error.code !== undefined
            ? { code: result.error.code }
            : {}),
        };
  writeJson(join(directory, "command.json"), {
    executable: process.execPath,
    args,
    timeoutMs: PROBE_TIMEOUT_MS,
    status: result.status,
    signal: result.signal,
    ...(spawnError !== undefined ? { error: spawnError } : {}),
  });
  if (result.error) {
    throw result.error;
  }
  assert.equal(
    result.status,
    0,
    `CLI probe exited ${String(result.status)} (${result.signal ?? "no signal"})${stderr === "" ? "" : `\n${stderr}`}`,
  );
  /** @type {Record<string, unknown>[]} */
  const events = [];
  for (const [index, line] of stdout.split("\n").entries()) {
    if (line.trim() === "") {
      continue;
    }
    try {
      events.push(readRecord(JSON.parse(line)));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new SyntaxError(`${stdoutFile}:${String(index + 1)}: ${error.message}`, {
          cause: error,
        });
      }
      throw error;
    }
  }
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
    realpathSync.native(string(observed.packageDir)) === realpathSync.native(host.packageDir),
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
