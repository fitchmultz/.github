import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  codingAgent,
  readObject,
  readRecord,
  records,
  string,
  run,
  sha256,
  writeJson,
} from "./common.mjs";

const usage = `Usage: node scripts/pack-fork.mjs SOURCE OUTPUT EXPECTED_SHA
Pack a built fork's public workspaces and write OUTPUT/receipt.json.
SOURCE and OUTPUT are relative to the caller's directory. EXPECTED_SHA must match SOURCE's Git HEAD.
OUTPUT must not exist; repository-local output must be inside SOURCE/.artifacts.
Run the fork's offline build before packing.
Example: node scripts/pack-fork.mjs ./fork ./fork-package FULL_FORK_SHA
Exit codes: 0 success/help; 1 invalid arguments, ref mismatch or packing failure.`;
if (["-h", "--help"].includes(process.argv[2] ?? "")) {
  console.log(usage);
  process.exit(0);
}
const [sourceArg, outputArg, expectedRef] = process.argv.slice(2);
assert.ok(
  sourceArg !== undefined &&
    sourceArg !== "" &&
    outputArg !== undefined &&
    outputArg !== "" &&
    expectedRef !== undefined &&
    expectedRef !== "" &&
    process.argv.length === 5,
  usage,
);
const source = resolve(sourceArg);
const output = resolve(outputArg);
const ref = run("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true }).trim();
assert.ok(ref === expectedRef, "Unexpected source commit");
const installSource = "packages/coding-agent/install-lock";
for (const file of ["package.json", "package-lock.json"]) {
  assert.ok(
    readFileSync(join(source, installSource, file), "utf8") ===
      run("git", ["show", `${ref}:${installSource}/${file}`], { cwd: source, quiet: true }),
    `Installer input differs from exact source: ${file}`,
  );
}
/** @param {string} file @param {string} name @param {Record<string, unknown>} options */
async function forkOperation(file, name, options) {
  const api = readRecord(await import(pathToFileURL(join(source, "scripts", file)).href));
  const operation = api[name];
  assert.ok(typeof operation === "function", `Missing fork operation: ${name}`);
  return readRecord(Reflect.apply(operation, undefined, [options]));
}
const artifactSet = await forkOperation("package-artifacts.mjs", "produceArtifactSet", {
  repoRoot: source,
  outDir: output,
  build: false,
});
assert.deepEqual(artifactSet.source, { commit: ref, dirty: false });
const packages = records(artifactSet.packages).map((pkg) => ({
  name: string(pkg.name),
  version: string(pkg.version),
  tarball: string(pkg.tarball),
  tarballPath: string(pkg.tarballPath),
  integrity: string(pkg.integrity),
}));
const stringEscapes = new Map([
  ["0", "\0"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\n", ""],
  ["\r", ""],
  ["\r\n", ""],
  ["\u2028", ""],
  ["\u2029", ""],
]);

/** @param {string} literal */
function decodeSpecifier(literal) {
  return literal
    .slice(1, -1)
    .replace(/\\(?:u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|\r\n|.)/gs, (match) => {
      const escape = match.slice(1);
      if (escape.startsWith("u{")) {
        return String.fromCodePoint(Number.parseInt(escape.slice(2, -1), 16));
      }
      if (escape.length > 1 && (escape.startsWith("u") || escape.startsWith("x"))) {
        return String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
      }
      return stringEscapes.get(escape) ?? escape;
    });
}

/** @param {string} text */
function* declarationTokens(text) {
  const tokenPattern =
    /^#![^\r\n\u2028\u2029]*|\s+|\/\*.*?\*\/|\/\/[^\r\n\u2028\u2029]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?:[$\u200C\u200D\p{ID_Continue}]|\\u(?:[\da-fA-F]{4}|\{[\da-fA-F]+\}))+|./suy;
  const templatePart = /(?:\\.|[^`$\\]|\$(?!\{))*(`|\$\{)/sy;
  /** @type {number[]} */
  const interpolationDepths = [];
  let offset = 0;
  while (offset < text.length) {
    tokenPattern.lastIndex = offset;
    const match = tokenPattern.exec(text);
    assert.ok(match !== null);
    const token = match[0];
    offset = tokenPattern.lastIndex;
    if (token.trim() !== "") {
      yield token;
    }

    // Ignore raw template text but resume tokenization inside ${...} types.
    const depth = interpolationDepths.at(-1);
    if (token === "`" || (token === "}" && depth === 0)) {
      if (token === "}") {
        interpolationDepths.pop();
      }
      templatePart.lastIndex = offset;
      const part = templatePart.exec(text);
      assert.ok(part !== null, "Unterminated declaration template literal");
      offset = templatePart.lastIndex;
      if (part[1] === "${") {
        interpolationDepths.push(0);
      }
    } else if (depth !== undefined && (token === "{" || token === "}")) {
      interpolationDepths[interpolationDepths.length - 1] = depth + (token === "{" ? 1 : -1);
    }
  }
}

/** @param {string} comment */
function referencePath(comment) {
  const attributes = /^\/\/\/\s*<reference\s+(.*?)\/>\s*$/.exec(comment)?.[1];
  if (attributes !== undefined) {
    for (const [, name, doubleQuoted, singleQuoted] of attributes.matchAll(
      /(?:^|\s)([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
    )) {
      if (name === "path") {
        return doubleQuoted ?? singleQuoted ?? null;
      }
    }
  }
  return null;
}

/** @param {readonly string[]} recent */
function expectsModuleSpecifier(recent) {
  switch (recent.at(-1) ?? "") {
    case "from":
    case "module":
    case "import":
      return true;
    case "(":
      return (
        recent.at(-2) === "import" ||
        (recent.at(-2) === "require" &&
          recent.at(-3) === "=" &&
          (recent.at(-5) === "import" || (recent.at(-5) === "type" && recent.at(-6) === "import")))
      );
    default:
      return false;
  }
}

/** @param {string} text @returns {Generator<{ specifier: string, reference: boolean }>} */
function* declarationSpecifiers(text) {
  /** @type {string[]} */
  const recent = [];
  for (const token of declarationTokens(text)) {
    if (token.startsWith("//") || token.startsWith("/*") || token.startsWith("#!")) {
      // Triple-slash references are only directives before the first code token.
      const specifier = recent.length === 0 ? referencePath(token) : null;
      if (specifier !== null) {
        yield { specifier, reference: true };
      }
      continue;
    }
    if (/^["']/.test(token) && expectsModuleSpecifier(recent)) {
      yield { specifier: decodeSpecifier(token), reference: false };
    }
    recent.push(token);
    if (recent.length > 6) {
      recent.shift();
    }
  }
}

/** @param {string} name @param {string} tarballPath */
function checkDeclarations(name, tarballPath) {
  using extracted = mkdtempDisposableSync(join(tmpdir(), "pi-fork-declarations-"));
  run("tar", ["-xf", tarballPath, "-C", extracted.path], { quiet: true });
  const packageRoot = join(extracted.path, "package");
  for (const entry of readdirSync(packageRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.d\.[cm]?ts$/.test(entry.name)) {
      continue;
    }
    const file = join(entry.parentPath, entry.name);
    const packageFile = posix.relative(packageRoot, file);
    for (const { specifier, reference } of declarationSpecifiers(readFileSync(file, "utf8"))) {
      const path = specifier.replaceAll("\\", "/");
      if (reference ? posix.isAbsolute(path) : !/^\.\.?(?:\/|$)/.test(path)) {
        continue;
      }
      const target = posix.join(posix.dirname(packageFile), path);
      assert.ok(
        target !== ".." && !target.startsWith("../"),
        `Declaration specifier escapes package in ${name}/${packageFile}: ${specifier}. Rebuild the fork outside .git* directories.`,
      );
    }
  }
}
try {
  for (const { name, tarballPath } of packages) {
    checkDeclarations(name, tarballPath);
  }
} catch (error) {
  rmSync(output, { recursive: true, force: true });
  throw error;
}
mkdirSync(join(output, "install-lock"));
for (const file of ["package.json", "package-lock.json"]) {
  copyFileSync(join(source, installSource, file), join(output, "install-lock", file));
}
copyFileSync(join(output, "install-lock/package.json"), join(output, "package.json"));
const manifest = await forkOperation("local-package-install.mjs", "wireConsumer", {
  artifactSet,
  consumerDirectory: output,
  packageNames: [codingAgent],
});
const lock = readObject(join(output, "install-lock/package-lock.json"));
const installed = readRecord(lock.packages);
readRecord(installed[""]).dependencies = manifest.dependencies;
for (const [path, value] of Object.entries(installed)) {
  const artifact = packages.find((pkg) => pkg.name === path.split("node_modules/").at(-1));
  if (!artifact) {
    continue;
  }
  const entry = readRecord(value);
  assert.equal(
    entry.version,
    artifact.version,
    `Source installer/artifact version mismatch: ${artifact.name}`,
  );
  entry.resolved = readRecord(manifest.overrides)[artifact.name];
  entry.integrity = artifact.integrity;
}
writeJson(join(output, "package-lock.json"), lock);
writeJson(join(output, "receipt.json"), {
  ref,
  node: process.version,
  npm: run("npm", ["--version"], { cwd: source, quiet: true }).trim(),
  lockSha256: sha256(join(source, "package-lock.json")),
  artifactManifestSha256: sha256(join(output, "manifest.json")),
  installFiles: Object.fromEntries(
    [
      "package.json",
      "package-lock.json",
      "install-lock/package.json",
      "install-lock/package-lock.json",
    ].map((file) => [file, sha256(join(output, file))]),
  ),
  modelDataManifestSha256: sha256(join(source, "packages/ai/src/providers/data/.manifest.json")),
  packages: packages.map(({ name, version, tarball, tarballPath, integrity }) => ({
    name,
    version,
    file: tarball,
    integrity,
    sha256: sha256(tarballPath),
  })),
});
