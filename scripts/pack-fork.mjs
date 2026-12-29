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
        yield "${";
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

/** @param {string | undefined} token */
function stringLiteral(token) {
  return token !== undefined && /^["']/.test(token) ? token : null;
}

/** @param {string | undefined} token */
function identifier(token) {
  return token !== undefined && /^(?:[$_\p{ID_Start}]|\\u)/u.test(token);
}

/** @param {readonly string[]} tokens @param {number} start */
function afterNamedBindings(tokens, start) {
  if (tokens[start] === "{") {
    const end = tokens.indexOf("}", start + 1);
    return end === -1 ? start : end + 1;
  }
  return tokens[start] === "*" ? start + (tokens[start + 1] === "as" ? 3 : 1) : start;
}

/** @param {readonly string[]} tokens @param {number} start */
function fromClause(tokens, start) {
  return tokens[start] === "from" ? stringLiteral(tokens[start + 1]) : null;
}

/** @param {readonly string[]} tokens @param {number} start */
function importClause(tokens, start) {
  if (!identifier(tokens[start])) {
    return fromClause(tokens, afterNamedBindings(tokens, start));
  }
  const next = tokens[start + 1];
  if (next === "=" && tokens[start + 2] === "require" && tokens[start + 3] === "(") {
    return stringLiteral(tokens[start + 4]);
  }
  if (next === ",") {
    return fromClause(tokens, afterNamedBindings(tokens, start + 2));
  }
  return fromClause(tokens, start + 1);
}

/** @param {readonly string[]} tokens @param {number} index */
function moduleClause(tokens, index) {
  const start = index + 1;
  const next = tokens[start];
  switch (tokens[index] ?? "") {
    case "import":
      return (
        stringLiteral(next) ??
        importClause(tokens, start) ??
        (next === "type" || next === "defer" || next === "source"
          ? importClause(tokens, start + 1)
          : null)
      );
    case "export": {
      const bindings = next === "type" ? start + 1 : start;
      const end = afterNamedBindings(tokens, bindings);
      return end !== bindings ? fromClause(tokens, end) : null;
    }
    default:
      return null;
  }
}

/** @param {readonly string[]} tokens @param {number} index */
function ambientBlock(tokens, index) {
  const keyword = tokens[index];
  if (keyword === "global" && tokens[index - 1] === "declare") {
    return { body: index + 1, specifier: null };
  }
  if (keyword !== "module" && keyword !== "namespace") {
    return null;
  }
  const name = tokens[index + 1];
  const specifier = keyword === "module" ? stringLiteral(name) : null;
  let body = index + 2;
  if (specifier === null) {
    if (!identifier(name)) {
      return null;
    }
    while (tokens[body] === "." && identifier(tokens[body + 1])) {
      body += 2;
    }
  }
  return { body, specifier };
}

/** @param {readonly string[]} tokens */
function* moduleSpecifiers(tokens) {
  // Only the file and ambient module blocks contain declaration statements.
  const statementScopes = [true];
  let moduleBody = -1;
  for (const [index, token] of tokens.entries()) {
    if (token === "{" || token === "${") {
      statementScopes.push(index === moduleBody);
      continue;
    }
    if (token === "}") {
      statementScopes.pop();
      continue;
    }
    if (token === "import" && tokens[index + 1] === "(" && tokens[index - 1] !== ".") {
      const specifier = stringLiteral(tokens[index + 2]);
      if (specifier !== null) {
        yield specifier;
      }
      continue;
    }
    if (statementScopes.at(-1) !== true) {
      continue;
    }
    const ambient = ambientBlock(tokens, index);
    if (ambient !== null) {
      moduleBody = ambient.body;
      if (ambient.specifier !== null) {
        yield ambient.specifier;
      }
    }
    const specifier = moduleClause(tokens, index);
    if (specifier !== null) {
      yield specifier;
    }
  }
}

/** @param {string} text @returns {Generator<{ specifier: string, reference: boolean }>} */
function* declarationSpecifiers(text) {
  /** @type {string[]} */
  const tokens = [];
  for (const token of declarationTokens(text)) {
    if (token.startsWith("//") || token.startsWith("/*") || token.startsWith("#!")) {
      // Triple-slash references are only directives before the first code token.
      const specifier = tokens.length === 0 ? referencePath(token) : null;
      if (specifier !== null) {
        yield { specifier, reference: true };
      }
    } else {
      tokens.push(token);
    }
  }
  for (const specifier of moduleSpecifiers(tokens)) {
    yield { specifier: decodeSpecifier(specifier), reference: false };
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
