import assert from "node:assert/strict";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readObject, sha256, writeJson } from "./json-io.mjs";
import { codingAgent } from "./npm-registry.mjs";
import { run } from "./process.mjs";
import { readRecord, records, string } from "./validation.mjs";
import { FORK_INSTALL_FILES } from "./workspace.mjs";

/** @import { Node } from "typescript/ast" */
/** @typedef {{ specifier: string, reference: boolean }} DeclarationSpecifier */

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
async function loadTypeScript() {
  // Resolve the compiler's public exports from the built fork's installed package.
  const compilerURL = pathToFileURL(
    realpathSync.native(join(source, "node_modules/typescript/package.json")),
  ).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const fromCompiler =
        context.parentURL === import.meta.url && specifier.startsWith("typescript/");
      return nextResolve(
        specifier,
        fromCompiler ? { ...context, parentURL: compilerURL } : context,
      );
    },
  });
  try {
    return {
      API: (await import("typescript/sync")).API,
      SyntaxKind: (await import("typescript/ast")).SyntaxKind,
      is: await import("typescript/ast/is"),
    };
  } finally {
    hooks.deregister();
  }
}

/** @param {readonly { name: string, tarballPath: string }[]} packages */
async function checkDeclarations(packages) {
  const { API, SyntaxKind, is } = await loadTypeScript();
  using compiler = new API();

  /** @param {string} file @returns {DeclarationSpecifier[]} */
  function scan(file) {
    using declaration = compiler.createSourceFile(file, readFileSync(file, "utf8"));
    const { sourceFile } = declaration;
    if (!sourceFile.isDeclarationFile) {
      return [];
    }
    const specifiers = [
      ...sourceFile.referencedFiles.map(({ fileName }) => ({
        specifier: fileName,
        reference: true,
      })),
      ...sourceFile.typeReferenceDirectives.map(({ fileName }) => ({
        specifier: fileName,
        reference: false,
      })),
    ];

    /** @param {Node} node */
    function visit(node) {
      /** @type {Node | undefined} */
      let specifier;
      if (is.isImportDeclaration(node) || is.isExportDeclaration(node)) {
        specifier = node.moduleSpecifier;
      } else if (
        is.isImportEqualsDeclaration(node) &&
        is.isExternalModuleReference(node.moduleReference)
      ) {
        specifier = node.moduleReference.expression;
      } else if (is.isModuleDeclaration(node)) {
        specifier = node.name;
      } else if (is.isImportTypeNode(node) && is.isLiteralTypeNode(node.argument)) {
        specifier = node.argument.literal;
      } else if (is.isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword) {
        specifier = node.arguments[0];
      }
      if (specifier !== undefined && is.isStringLiteralLikeNode(specifier)) {
        specifiers.push({ specifier: specifier.text, reference: false });
      }
      node.forEachChild(visit);
    }
    visit(sourceFile);
    return specifiers;
  }

  for (const { name, tarballPath } of packages) {
    checkDeclarationTarball(name, tarballPath, scan);
  }
}

/** @param {string} name @param {string} tarballPath @param {(file: string) => DeclarationSpecifier[]} scan */
function checkDeclarationTarball(name, tarballPath, scan) {
  using extracted = mkdtempDisposableSync(join(tmpdir(), "pi-fork-declarations-"));
  run("tar", ["-xf", tarballPath, "-C", extracted.path], {
    env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: undefined },
    quiet: true,
  });
  const packageRoot = join(extracted.path, "package");
  for (const entry of readdirSync(packageRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.includes(".d.") || !/\.[cm]?ts$/.test(entry.name)) {
      continue;
    }
    const file = join(entry.parentPath, entry.name);
    const packageFile = posix.relative(packageRoot, file);
    for (const { specifier, reference } of scan(file)) {
      const path = specifier.replaceAll("\\", "/");
      const absolute = posix.isAbsolute(path) || /^[A-Za-z]:\//.test(path);
      assert.ok(
        !absolute,
        `Declaration specifier escapes package in ${name}/${packageFile}: ${specifier}. Rebuild the fork outside .git* directories.`,
      );
      if (!reference && !/^\.\.?(?:\/|$)/.test(path)) {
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
const outputExisted = lstatSync(output, { throwIfNoEntry: false }) !== undefined;
try {
  const artifactSet = await forkOperation("package-artifacts.mjs", "produceArtifactSet", {
    repoRoot: source,
    outDir: output,
    build: false,
  });
  assert.deepEqual(artifactSet["source"], { commit: ref, dirty: false });
  const packages = records(artifactSet["packages"]).map((pkg) => ({
    name: string(pkg["name"]),
    version: string(pkg["version"]),
    tarball: string(pkg["tarball"]),
    tarballPath: string(pkg["tarballPath"]),
    integrity: string(pkg["integrity"]),
  }));
  await checkDeclarations(packages);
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
  const installed = readRecord(lock["packages"]);
  readRecord(installed[""])["dependencies"] = manifest["dependencies"];
  const overrides = readRecord(manifest["overrides"]);
  const packagesByName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const rewrittenPaths = new Set();
  const marker = "node_modules/";
  for (const [path, value] of Object.entries(installed)) {
    const index = path.lastIndexOf(marker);
    if (index === -1) {
      continue;
    }
    const artifact = packagesByName.get(path.slice(index + marker.length));
    if (!artifact) {
      continue;
    }
    const entry = readRecord(value);
    assert.equal(
      entry["version"],
      artifact.version,
      `Source installer/artifact version mismatch: ${artifact.name}`,
    );
    entry["resolved"] = overrides[artifact.name];
    entry["integrity"] = artifact.integrity;
    rewrittenPaths.add(path);
  }
  assert.ok(
    rewrittenPaths.has(`node_modules/${codingAgent}`),
    `Source installer lock is missing top-level node_modules/${codingAgent}`,
  );
  writeJson(join(output, "package-lock.json"), lock);
  writeJson(join(output, "receipt.json"), {
    ref,
    node: process.version,
    npm: run("npm", ["--version"], { cwd: source, quiet: true }).trim(),
    lockSha256: sha256(join(source, "package-lock.json")),
    artifactManifestSha256: sha256(join(output, "manifest.json")),
    installFiles: Object.fromEntries(
      FORK_INSTALL_FILES.map((file) => [file, sha256(join(output, file))]),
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
} catch (error) {
  if (!outputExisted) {
    rmSync(output, { recursive: true, force: true });
  }
  throw error;
}
