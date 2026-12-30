import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, matchesGlob, relative, resolve, sep } from "node:path";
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
/** @param {string} root @param {string} realRoot @param {string} resolved @param {string} kind @param {string} pattern */
function assertContainedPath(root, realRoot, resolved, kind, pattern) {
  assert.ok(
    !isOutsideDirectory(root, resolved),
    `Packaged ${kind} escapes package directory: ${pattern}`,
  );
  if (existsSync(resolved)) {
    assert.ok(
      !isOutsideDirectory(realRoot, realpathSync.native(resolved)),
      `Packaged ${kind} escapes package directory: ${pattern}`,
    );
  }
}

/** @param {string} root @param {string} target @param {string} normalized */
function matchesGlobTarget(root, target, normalized) {
  const relPosix = relative(root, target).split(sep).join("/");
  return (
    matchesGlob(relPosix, normalized) ||
    (!normalized.includes("/") && matchesGlob(basename(target), normalized))
  );
}

/** @param {string} root @param {string} candidate @param {string} pattern @param {string} kind */
function matchesBangExclude(root, candidate, pattern, kind) {
  if (pattern === "") {
    return false;
  }
  const normalized = pattern.replace(/^\.[\\/]/, "").replaceAll("\\", "/");
  if (matchesGlobTarget(root, candidate, normalized)) {
    return true;
  }
  return (
    kind === "skills" &&
    basename(candidate) === "SKILL.md" &&
    matchesGlobTarget(root, dirname(candidate), normalized)
  );
}

/** @param {string} candidate @param {string} target @param {string} kind */
function matchesExactOverride(candidate, target, kind) {
  return (
    candidate === target ||
    (kind === "skills" && basename(candidate) === "SKILL.md" && dirname(candidate) === target)
  );
}

/** @param {string} root @param {string} realRoot @param {string} directory @param {string} kind @param {string} entry @returns {string[]} */
function collectDirectoryFiles(root, realRoot, directory, kind, entry) {
  /** @type {string[]} */
  const files = [];
  const visited = new Set([realpathSync.native(directory)]);
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop();
    assert.ok(current !== undefined);
    for (const child of readdirSync(current, { withFileTypes: true })) {
      if (child.name.startsWith(".") || child.name === "node_modules") {
        continue;
      }
      const fullPath = join(current, child.name);
      assertContainedPath(root, realRoot, fullPath, kind, entry);
      assert.ok(existsSync(fullPath), `Missing packaged ${kind}: ${entry}`);
      const stats = statSync(fullPath);
      if (stats.isDirectory()) {
        const realDir = realpathSync.native(fullPath);
        if (!visited.has(realDir)) {
          visited.add(realDir);
          pending.push(fullPath);
        }
      } else if (stats.isFile()) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

/** @param {string} root @param {string} realRoot @param {string} kind @param {readonly string[]} sourceEntries */
function collectResourceCandidates(root, realRoot, kind, sourceEntries) {
  /** @type {Set<string>} */
  const candidates = new Set();
  for (const entry of sourceEntries) {
    assert.ok(entry !== "", `Missing packaged ${kind}: ${entry}`);
    const matches = /[?*]/.test(entry)
      ? fs.globSync(entry, { cwd: root }).map((match) => resolve(root, match))
      : [resolve(root, entry)];
    assert.ok(matches.length > 0, `Missing packaged ${kind}: ${entry}`);
    for (const resolved of matches) {
      assertContainedPath(root, realRoot, resolved, kind, entry);
      assert.ok(existsSync(resolved), `Missing packaged ${kind}: ${entry}`);
      if (statSync(resolved).isDirectory()) {
        const files = collectDirectoryFiles(root, realRoot, resolved, kind, entry);
        assert.ok(files.length > 0, `Missing packaged ${kind}: ${entry}`);
        for (const file of files) {
          candidates.add(file);
        }
      } else {
        candidates.add(resolved);
      }
    }
  }
  return candidates;
}

/** @param {string} root @param {string} realRoot @param {string} kind @param {readonly string[]} patterns */
function checkResourceKind(root, realRoot, kind, patterns) {
  if (patterns.length === 0) {
    return;
  }
  const sourceEntries = patterns.filter(
    (pattern) => !pattern.startsWith("!") && !pattern.startsWith("+") && !pattern.startsWith("-"),
  );
  const bangExcludes = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  const forceIncludes = patterns
    .filter((pattern) => pattern.startsWith("+"))
    .map((pattern) => pattern.slice(1));
  const forceExcludes = patterns
    .filter((pattern) => pattern.startsWith("-") && pattern.length > 1)
    .map((pattern) => resolve(root, pattern.slice(1)));
  for (const target of forceIncludes) {
    assert.ok(target !== "", `Missing packaged ${kind}: +${target}`);
    assertContainedPath(root, realRoot, resolve(root, target), kind, `+${target}`);
  }
  assert.ok(sourceEntries.length > 0, `Missing packaged ${kind}: ${patterns.join(", ")}`);
  const candidates = collectResourceCandidates(root, realRoot, kind, sourceEntries);
  /** @type {Set<string>} */
  const enabled = new Set(candidates);
  for (const candidate of candidates) {
    if (
      bangExcludes.some((excludePattern) =>
        matchesBangExclude(root, candidate, excludePattern, kind),
      )
    ) {
      enabled.delete(candidate);
    }
  }
  for (const target of forceIncludes) {
    const resolved = resolve(root, target);
    for (const candidate of candidates) {
      if (matchesExactOverride(candidate, resolved, kind)) {
        enabled.add(candidate);
      }
    }
  }
  for (const candidate of enabled) {
    if (forceExcludes.some((excluded) => matchesExactOverride(candidate, excluded, kind))) {
      enabled.delete(candidate);
    }
  }
  assert.ok(enabled.size > 0, `Missing packaged ${kind}: ${patterns.join(", ")}`);
}

/** @param {string} packageDir */
export function checkResources(packageDir) {
  const root = resolve(packageDir);
  const realRoot = realpathSync.native(root);
  const manifestPath = join(root, "package.json");
  const manifest = readObject(manifestPath);
  assertHostProvidedPackages(manifest, manifestPath);
  for (const kind of ["extensions", "skills", "prompts", "themes"]) {
    const patterns = readArray(readRecord(manifest.pi ?? {})[kind] ?? []).map((pattern) =>
      string(pattern),
    );
    checkResourceKind(root, realRoot, kind, patterns);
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
