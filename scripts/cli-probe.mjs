import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readObject, writeJson } from "./json-io.mjs";
import { isOutsideDirectory, readArray, readRecord, string } from "./validation.mjs";
import { assertHostProvidedPackages } from "./hosts.mjs";
import { probeModel } from "./observer/probe-model.mjs";

const PROBE_TIMEOUT_MS = 45_000;

// When spawn fails Node can omit the pipes despite the string overload.
/** @param {string | null | undefined} text */
const output = (text) => text ?? "";

/** @param {string} realRoot @param {string} entry @param {string} kind @param {string} raw */
function resolveEntry(realRoot, entry, kind, raw) {
  assert.ok(entry !== "", `Missing packaged ${kind}: ${raw}`);
  const resolved = resolve(realRoot, entry);
  assert.ok(
    !isAbsolute(entry) && !isOutsideDirectory(realRoot, resolved),
    `Packaged ${kind} escapes package directory: ${raw}`,
  );
  return resolved;
}

/** @param {string} realRoot @param {string} resolved @param {string} kind @param {string} raw */
function assertPackagedPath(realRoot, resolved, kind, raw) {
  assert.ok(
    !isOutsideDirectory(realRoot, resolved) &&
      !isOutsideDirectory(realRoot, realpathSync.native(resolved)),
    `Packaged ${kind} escapes package directory: ${raw}`,
  );
}

/** @param {string} realRoot @param {string} kind @param {readonly string[]} entries */
function checkResourceKind(realRoot, kind, entries) {
  const bangExcludes = entries.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const exactExcludes = new Set(
    entries
      .filter((p) => p.startsWith("-") && p.length > 1)
      .map((p) => resolve(realRoot, p.slice(1))),
  );
  /** @type {string[]} */
  const forcedPaths = [];
  for (const raw of entries.filter((p) => p.startsWith("+"))) {
    const resolved = resolveEntry(realRoot, raw.slice(1), kind, raw);
    assert.ok(existsSync(resolved), `Missing packaged ${kind}: ${raw}`);
    assertPackagedPath(realRoot, resolved, kind, raw);
    if (!exactExcludes.has(resolved)) {
      forcedPaths.push(relative(realRoot, resolved).split(sep).join("/"));
    }
  }
  /** @param {string} relPath @param {string} resolvedPath */
  const isExcluded = (relPath, resolvedPath) =>
    exactExcludes.has(resolvedPath) ||
    bangExcludes.some((ex) => matchesGlob(relPath, ex.replace(/^\.[\\/]/, "")));
  for (const pattern of entries.filter(
    (p) => !p.startsWith("!") && !p.startsWith("-") && !p.startsWith("+"),
  )) {
    const resolved = resolveEntry(realRoot, pattern, kind, pattern);
    const literalRel = relative(realRoot, resolved).split(sep).join("/");
    const literalMatch = existsSync(resolved) && !isExcluded(literalRel, resolved);
    if (literalMatch) {
      assertPackagedPath(realRoot, resolved, kind, pattern);
    }
    const normalizedPattern = pattern.replace(/^\.[\\/]/, "").replaceAll("\\", "/");
    const matches = fs
      .globSync(pattern, { cwd: realRoot })
      .map((match) => match.split(sep).join("/"))
      .filter((match) => !isExcluded(match, resolve(realRoot, match)))
      .map((match) => resolve(realRoot, match));
    for (const match of matches) {
      assert.ok(existsSync(match), `Missing packaged ${kind}: ${pattern}`);
      assertPackagedPath(realRoot, match, kind, pattern);
    }
    const restored = forcedPaths.some((forced) => matchesGlob(forced, normalizedPattern));
    assert.ok(
      literalMatch || matches.length > 0 || restored,
      `Missing packaged ${kind}: ${pattern}`,
    );
  }
}

/** @param {string} packageDir */
export function checkResources(packageDir) {
  const realRoot = realpathSync.native(packageDir);
  const manifestPath = join(realRoot, "package.json");
  const manifest = readObject(manifestPath);
  assertHostProvidedPackages(manifest, manifestPath);
  for (const kind of ["extensions", "skills", "prompts", "themes"]) {
    const entries = readArray(readRecord(manifest["pi"] ?? {})[kind] ?? []).map((pattern) =>
      string(pattern),
    );
    checkResourceKind(realRoot, kind, entries);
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
    events.filter((event) => event["type"] === "extension_error"),
    [],
    "Native extension lifecycle errors",
  );
  assert.ok(
    events.some(
      (event) =>
        event["id"] === "qualification" &&
        event["type"] === "response" &&
        event["success"] === true,
    ),
    "Probe command did not complete",
  );
  assert.ok(
    !events.some((event) => event["type"] === "agent_start"),
    "Fixture unexpectedly started a model turn",
  );
  const observed = readObject(observation);
  assert.deepEqual(
    observed["selectedModel"],
    probeModel,
    "Consumer probe selected a different model",
  );
  assert.ok(
    realpathSync.native(string(observed["packageDir"])) === realpathSync.native(host.packageDir),
    "Consumer probe loaded a different package directory",
  );
  assert.equal(observed["version"], host.version);
  assert.equal(observed["indexSha256"], host.indexSha256);
  assert.equal(observed["cliSha256"], host.cliSha256);
  return observed;
}

/** @param {unknown} observation @param {string} key */
export function resourceNames(observation, key) {
  return readArray(readRecord(observation)[key])
    .map((value) => (typeof value === "string" ? value : string(readRecord(value)["name"])))
    .sort();
}
