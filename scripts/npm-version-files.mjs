import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { readObject } from "./json-io.mjs";
import { run } from "./process.mjs";
import { compareCodeUnits, isRecord, present, readRecord } from "./validation.mjs";
import { isolatedEnvironment, stageSource, worktreePaths } from "./workspace.mjs";
import {
  changelogFragment,
  pluginFiles,
  pluginVersion,
  previousPluginVersion,
} from "./npm-package.mjs";
import { versionParts } from "./npm-release-core.mjs";
/** @typedef {{version:string,notes:string,date:string,supersededVersion:string|undefined,fragmentNotes:string[]}} ReleaseNotes */
const pendingStart = "<!-- npm-release:unreleased:start -->";
const pendingEnd = "<!-- npm-release:unreleased:end -->";
const carriedStart = "<!-- npm-release:carried:start -->";
const carriedEnd = "<!-- npm-release:carried:end -->";
const npmFiles = ["package.json", "package-lock.json", "CHANGELOG.md"];
const reservedMarker = /<!--\s*npm-release:(?:unreleased|carried):(?:start|end)\s*-->/;
const levelTwo = /^ {0,3}##[ \t]+/;
const regularGitMode = /^100(?:644|755)$/;
const rawDiffHeader = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ADM])$/;
const quotePrefix = /^ {0,3}> ?/;
const listMarker = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?= |$)/;
const thematicBreak = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;
const atxHeading = /^ {0,3}#{1,6}(?: |$)/;
const htmlCommentStart = /^ {0,3}<!--/;
const setextUnderline = /^ {0,3}(?:=+|-+) *$/;
/** @typedef {"quote" | number} Container */

/** @param {string} line */
function tabColumns(line) {
  let extra = 0;
  return line.replace(/\t/g, (_tab, /** @type {number} */ index) => {
    const width = 4 - ((index + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}

/** @param {string} line @param {Container[]} containers */
function continueContainers(line, containers) {
  let content = line;
  let depth = 0;
  for (const container of containers) {
    if (container === "quote") {
      const prefix = quotePrefix.exec(content)?.[0];
      if (prefix === undefined) {
        break;
      }
      content = content.slice(prefix.length);
    } else if (content.startsWith(" ".repeat(container)) || content.trim() === "") {
      content = content.slice(container);
    } else {
      break;
    }
    depth++;
  }
  return { content, depth };
}

/** @param {string} line @param {Container[]} containers @param {number} paragraphDepth */
function openContainers(line, containers, paragraphDepth) {
  let content = line;
  for (;;) {
    const quote = quotePrefix.exec(content)?.[0];
    if (quote !== undefined) {
      containers.push("quote");
      content = content.slice(quote.length);
      continue;
    }
    const item = listMarker.exec(content);
    if (item === null || thematicBreak.test(content)) {
      return content;
    }
    const [marker, start] = item;
    const rest = content.slice(marker.length);
    if (
      containers.length === paragraphDepth &&
      (rest.trim() === "" || (start !== undefined && Number(start) !== 1))
    ) {
      return content;
    }
    // One to four spaces separate marker and content; more starts indented code.
    const padding = /^ {1,4}(?=\S)/.exec(rest)?.[0].length ?? 1;
    containers.push(marker.length + padding);
    content = rest.slice(padding);
  }
}

/** @param {string} line */
function lineFence(line) {
  const [, marker = "", tail = ""] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
  const opens = marker !== "" && (!marker.startsWith("`") || !tail.includes("`"));
  return { marker, tail, opens };
}

/** @param {string} line @param {boolean} continuing */
function isParagraphLine(line, continuing) {
  if (
    line.trim() === "" ||
    atxHeading.test(line) ||
    htmlCommentStart.test(line) ||
    thematicBreak.test(line)
  ) {
    return false;
  }
  return continuing ? !setextUnderline.test(line) : !line.startsWith("    ");
}

/** @param {string} line @param {number} depth */
function remainingCommentDepth(line, depth) {
  return line.includes("-->") ? -1 : depth;
}

/** @param {string} text */
function* outsideFences(text) {
  /** @type {Container[]} */
  const containers = [];
  /** @type {{marker:string, depth:number} | null} */
  let fence = null;
  let commentDepth = -1;
  let paragraphDepth = -1;
  for (const { 0: line, index } of text.matchAll(/^[^\n]*/gm)) {
    // Expand tabs only for matching block prefixes. Keep the original line for the changelog.
    const { content, depth } = continueContainers(tabColumns(line), containers);
    containers.length = depth;
    if (commentDepth === depth) {
      commentDepth = remainingCommentDepth(content, depth);
      continue;
    }
    commentDepth = -1;
    // Only a paragraph in the same container can block a list marker. A dedent can start a sibling.
    const paragraph = paragraphDepth === depth ? depth : -1;
    if (fence !== null && depth < fence.depth) {
      // A fence ends with its container, but an unclosed fence at EOF is unsafe to append to.
      if (content.trim() === "") {
        continue;
      }
      fence = null;
    }
    const block = fence === null ? openContainers(content, containers, paragraph) : content;
    const { marker, tail, opens } = lineFence(block);
    if (fence !== null) {
      if (marker.startsWith(fence.marker) && tail.trim() === "") {
        fence = null;
      }
    } else if (opens) {
      fence = { marker, depth: containers.length };
      paragraphDepth = -1;
    } else {
      commentDepth = htmlCommentStart.test(block)
        ? remainingCommentDepth(block, containers.length)
        : -1;
      paragraphDepth = isParagraphLine(block, paragraph === containers.length)
        ? containers.length
        : -1;
      if (containers.length === 0) {
        yield { line, index };
      }
    }
  }
  assert.ok(fence === null, "Unclosed fenced code block in changelog or release notes");
  assert.ok(commentDepth !== 0, "Unclosed top-level HTML comment in changelog or release notes");
}

/** @param {string} text */
const normalizeLineEndings = (text) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");

// Note content nests under its version heading; a level-2 heading would end the version section.
/** @param {string} text */
function nestHeading(text) {
  const normalized = normalizeLineEndings(text);
  if (normalized.trim() === "") {
    return "";
  }
  let result = "";
  let offset = 0;
  for (const { line, index } of outsideFences(normalized)) {
    if (levelTwo.test(line)) {
      result += normalized.slice(offset, index) + line.replace(levelTwo, "### ");
      offset = index + line.length;
    }
  }
  return (result + normalized.slice(offset)).replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
}

/** @param {string} text */
function newNotes(text) {
  assert.ok(!reservedMarker.test(text), "Release notes contain embedded npm-release markers");
  return nestHeading(text);
}

/** @param {string[]} paths */
function sortPaths(paths) {
  return [...paths].sort(compareCodeUnits);
}

/** @param {string} source @param {string[]} args */
function inspectGit(source, args) {
  const result = spawnSync("git", args, {
    cwd: source,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  const context = `git ${args.join(" ")}: ${result.signal ?? String(result.status)}: ${result.stderr.trim()}`;
  assert.equal(result.signal, null, context);
  return { ...result, context };
}

/** @param {string} source @param {string} ref */
export function treeFragments(source, ref) {
  const listed = inspectGit(source, ["ls-tree", "-z", ref, "--", "changelog.d/"]);
  assert.equal(listed.status, 0, listed.context);
  const paths = sortPaths(
    listed.stdout
      .split("\0")
      .filter(Boolean)
      .flatMap((entry) => {
        const tab = entry.indexOf("\t");
        if (tab < 0) {
          return [];
        }
        const [mode, type] = entry.slice(0, tab).split(" ");
        const path = entry.slice(tab + 1);
        return type === "blob" &&
          mode !== undefined &&
          regularGitMode.test(mode) &&
          changelogFragment(path)
          ? [path]
          : [];
      }),
  );
  const notes = paths
    .map((path) => {
      const fragment = inspectGit(source, ["show", `${ref}:${path}`]);
      assert.equal(fragment.status, 0, fragment.context);
      return newNotes(fragment.stdout);
    })
    .filter(Boolean);
  return { paths, notes };
}

/** @param {string} text */
export function changelogHeadings(text) {
  const normalized = normalizeLineEndings(text);
  const headings = [];
  let blockEnd = -1;
  for (const { line, index } of outsideFences(normalized)) {
    const marker = line.trim();
    if (marker === pendingStart || marker === carriedStart) {
      const end = marker === pendingStart ? pendingEnd : carriedEnd;
      blockEnd = normalized.indexOf(end, index + line.length);
    }
    if (
      levelTwo.test(line) &&
      (index > blockEnd || /^ {0,3}##[ \t]+\[?(?:v?\d|unreleased\b)/i.test(line))
    ) {
      headings.push({ line, index });
    }
  }
  return headings;
}

/** @param {string} text @param {ReturnType<typeof changelogHeadings>} headings @param {RegExp} heading */
export function changelogSection(text, headings, heading) {
  const normalized = normalizeLineEndings(text);
  const matches = headings.filter(({ line }) => heading.test(line));
  assert.ok(matches.length <= 1, `Duplicate changelog heading: ${matches[0]?.line ?? ""}`);
  const [match] = matches;
  if (!match) {
    return null;
  }
  const headerEnd = match.index + match.line.length;
  const end = headings[headings.indexOf(match) + 1]?.index ?? normalized.length;
  return { headerEnd, end, body: normalized.slice(headerEnd, end) };
}

/** @param {string} version */
export function versionHeadingPattern(version) {
  return new RegExp(`^ {0,3}##[ \\t]+\\[?v?${version.replaceAll(".", "\\.")}\\]?(?:[ \\t].*)?$`);
}

/** @param {string} release */
function noteBlock(release, startMarker = pendingStart, endMarker = pendingEnd) {
  const start = release.indexOf(startMarker);
  const end = release.indexOf(endMarker);
  assert.ok(
    start >= 0 &&
      end > start &&
      release.indexOf(startMarker, start + startMarker.length) < 0 &&
      release.indexOf(endMarker, end + endMarker.length) < 0,
    "The superseded version's note markers are missing or ambiguous",
  );
  return {
    start,
    end: end + endMarker.length,
    body: release.slice(start + startMarker.length, end),
  };
}

/** @param {string} changelog @param {ReturnType<typeof changelogHeadings>} headings @param {string} supersededVersion */
function carryNotes(changelog, headings, supersededVersion) {
  versionParts(supersededVersion);
  const section = changelogSection(changelog, headings, versionHeadingPattern(supersededVersion));
  assert.ok(section, "The superseded version changelog section is missing");
  const pending = noteBlock(section.body);
  const previous =
    section.body.includes(carriedStart) || section.body.includes(carriedEnd)
      ? noteBlock(section.body, carriedStart, carriedEnd)
      : null;
  assert.ok(
    !previous || pending.end <= previous.start,
    "The superseded version's note markers overlap or are out of order",
  );
  return [previous?.body ?? "", pending.body].map(newNotes).filter(Boolean).join("\n\n");
}
/** @param {string} changelog @param {ReleaseNotes} release */
function versionChangelog(
  changelog,
  { version, notes: generated, date, supersededVersion, fragmentNotes },
) {
  versionParts(version);
  const text = normalizeLineEndings(changelog);
  const headings = changelogHeadings(text);
  assert.ok(
    !changelogSection(text, headings, versionHeadingPattern(version)),
    `Changelog already has a heading for ${version}`,
  );
  const notes = newNotes(generated);
  assert.ok(notes !== "", "Generated release notes are empty");
  const carried =
    supersededVersion === undefined ? "" : carryNotes(text, headings, supersededVersion);
  const unreleased = changelogSection(
    text,
    headings,
    /^ {0,3}##[ \t]+\[?Unreleased\]?(?:[ \t].*)?$/i,
  );
  const position = headings[0]?.index ?? text.length;
  assert.ok(
    !reservedMarker.test(text.slice(0, position)),
    "Changelog contains embedded npm-release markers before its first section",
  );
  const prefix = text.slice(0, unreleased?.headerEnd ?? position).trimEnd();
  const pending = [unreleased?.body ?? "", ...fragmentNotes].map(newNotes).filter(Boolean);
  const pendingBlock =
    pending.length > 0
      ? [pendingStart, pending.join("\n\n"), pendingEnd]
      : [pendingStart, pendingEnd];
  const carriedBlock = carried !== "" ? [carriedStart, carried, carriedEnd].join("\n") : "";
  const suffix = text.slice(unreleased?.end ?? position).trimEnd();
  return (
    [prefix, `## ${version} - ${date}`, pendingBlock.join("\n"), carriedBlock, notes, suffix]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

/** @param {string} root @param {string} file */
function regularFile(root, file) {
  const path = resolve(root, file);
  return path.startsWith(root.endsWith(sep) ? root : root + sep) &&
    lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
    realpathSync.native(path) === path
    ? path
    : null;
}

/** @param {string} root @param {string} file */
function requireRegularFile(root, file) {
  const path = regularFile(root, file);
  assert.ok(path !== null, `Expected ${file} to be a regular file inside the checkout`);
  return path;
}

/** @param {string} source @param {string} version */
function setVersion(source, version) {
  using root = mkdtempDisposableSync(join(tmpdir(), "npm-version-"));
  const env = isolatedEnvironment(root.path);
  run(
    "npm",
    ["version", version, "--no-git-tag-version", "--ignore-scripts", "--allow-same-version"],
    { cwd: source, env },
  );
  const manifest = readObject(join(source, "package.json"));
  assert.equal(manifest["version"], version);
  const lock = readObject(join(source, "package-lock.json"));
  assert.equal(lock["version"], version, "npm did not update the lockfile version");
  assert.equal(
    readRecord(readRecord(lock["packages"])[""])["version"],
    version,
    "npm did not update the lockfile root version",
  );
  const files = [...npmFiles];
  for (const file of pluginFiles(manifest, () => worktreePaths(source))) {
    const path = regularFile(source, file);
    if (path === null) {
      continue;
    }
    const plugin = pluginVersion(readFileSync(path, "utf8"));
    if (plugin) {
      writeFileSync(path, plugin.prefix + JSON.stringify(version) + plugin.suffix);
      files.push(file);
    }
  }
  return files;
}

/** @param {string} source @param {ReleaseNotes} release */
export function stageVersion(source, release) {
  const root = realpathSync.native(source);
  const path = requireRegularFile(root, "CHANGELOG.md");
  const nextChangelog = versionChangelog(readFileSync(path, "utf8"), release);
  requireRegularFile(root, "package.json");
  requireRegularFile(root, "package-lock.json");
  const files = setVersion(root, release.version);
  writeFileSync(path, nextChangelog);
  return files;
}

/** @param {string} staged @param {string} [modules] */
function reuseModules(staged, modules) {
  const destination = join(staged, "node_modules");
  if (
    modules === undefined ||
    lstatSync(modules, { throwIfNoEntry: false })?.isDirectory() !== true ||
    lstatSync(destination, { throwIfNoEntry: false }) !== undefined
  ) {
    return false;
  }
  try {
    renameSync(modules, destination);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EXDEV") {
      return false;
    }
    throw error;
  }
}

/** @param {string} source @param {string} [modules] */
export function formatVersion(source, modules) {
  const checkout = realpathSync.native(source);
  const manifest = readObject(requireRegularFile(checkout, "package.json"));
  if (!present(readRecord(manifest["scripts"] ?? {})["format"])) {
    return;
  }
  const destinations = npmFiles.map((file) => requireRegularFile(checkout, file));
  using root = mkdtempDisposableSync(join(tmpdir(), "npm-version-format-"));
  const env = isolatedEnvironment(root.path);
  const staged = join(realpathSync.native(root.path), "source");
  stageSource(checkout, staged);
  // The comparison ends with a locked install. Move only that install into
  // the clean formatting checkout, never the build output or host overrides.
  if (!reuseModules(staged, modules)) {
    run("npm", ["ci", "--ignore-scripts"], { cwd: staged, env });
  }
  run("npm", ["run", "format"], { cwd: staged, env });
  // Plugin manifests must retain every byte outside the version token.
  const files = npmFiles.map((file) => requireRegularFile(staged, file));
  for (const [index, destination] of destinations.entries()) {
    const from = files[index];
    assert.ok(from !== undefined);
    copyFileSync(from, destination);
  }
}

/** @param {string} source @param {string[]} args @param {import("./process.mjs").RunOptions} [options] */
export function git(source, args, options = {}) {
  return run("git", args, { cwd: source, quiet: true, ...options }).trim();
}

/** @param {string} source @param {string} ancestor @param {string} descendant */
export function isAncestor(source, ancestor, descendant) {
  const result = inspectGit(source, ["merge-base", "--is-ancestor", ancestor, descendant]);
  assert.ok(result.status === 0 || result.status === 1, result.context);
  return result.status === 0;
}

/** @param {string} source @param {string} commit @param {string} file */
export function manifestAt(source, commit, file) {
  const result = inspectGit(source, ["show", `${commit}:${file}`]);
  if (result.status === 0) {
    try {
      return readRecord(JSON.parse(result.stdout.replace(/^\uFEFF/, "")));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new SyntaxError(`${commit}:${file}: ${error.message}`, { cause: error });
      }
      throw error;
    }
  }
  const listed = inspectGit(source, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", file]);
  assert.equal(listed.status, 0, listed.context);
  assert.equal(listed.stdout, "", result.context);
  return null;
}

/** @param {string} source @param {string} ref @param {string[]} [paths] */
export function treeFileModes(source, ref, paths = []) {
  const entries = git(source, [
    "--literal-pathspecs",
    "ls-tree",
    "-rz",
    "--format=%(objectmode) %(path)",
    ref,
    "--",
    ...paths,
  ]);
  return new Map(
    entries
      .split("\0")
      .filter((entry) => entry[6] === " " && regularGitMode.test(entry.slice(0, 6)))
      .map((entry) => [entry.slice(7), entry.slice(0, 6)]),
  );
}

/** @param {string} before @param {string} after @param {string} status */
function regularModeChange(before, after, status) {
  switch (status) {
    case "A":
      return before === "000000" && regularGitMode.test(after);
    case "D":
      return regularGitMode.test(before) && after === "000000";
    case "M":
      return before === after && regularGitMode.test(before);
    default:
      return false;
  }
}

/** @param {string} source @param {string} from @param {string} to */
function versionChanges(source, from, to) {
  const fields = git(source, ["diff", "--raw", "-z", "--no-renames", from, to, "--"]).split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    return null;
  }
  /** @type {Map<string,string>} */
  const changed = new Map();
  for (let index = 0; index < fields.length; index += 2) {
    const [, before = "", after = "", status = ""] = rawDiffHeader.exec(fields[index] ?? "") ?? [];
    const path = fields[index + 1];
    if (!present(path) || !regularModeChange(before, after, status)) {
      return null;
    }
    changed.set(path, status);
  }
  return changed;
}

/** @param {Record<string,unknown>} lock @param {string} version */
function hasMatchingLockVersion(lock, version) {
  return (
    lock["version"] === version &&
    isRecord(lock["packages"]) &&
    isRecord(lock["packages"][""]) &&
    lock["packages"][""]["version"] === version
  );
}

/** @param {Record<string,unknown> | null} manifest @param {string} file */
function unversionedManifest(manifest, file) {
  if (!manifest || (file === "package.json" && typeof manifest["version"] !== "string")) {
    return null;
  }
  delete manifest["version"];
  if (
    file === "package-lock.json" &&
    isRecord(manifest["packages"]) &&
    isRecord(manifest["packages"][""])
  ) {
    delete manifest["packages"][""]["version"];
  }
  // Preserve key insertion order so semantic reorders such as package.json `exports` conditions are detected.
  return JSON.stringify(manifest);
}

/** @param {string} source @param {string} from @param {string} to @param {string} targetVersion @param {string} file @param {Map<string,string>} changed @param {string | undefined} publishedVersion */
function pluginVersionOnly(source, from, to, targetVersion, file, changed, publishedVersion) {
  /** @param {string} commit */
  const pluginAt = (commit) => {
    const result = inspectGit(source, ["show", `${commit}:${file}`]);
    assert.equal(result.status, 0, result.context);
    return result.stdout;
  };
  const plugin = pluginVersion(pluginAt(to));
  if (plugin && plugin.version !== targetVersion) {
    return false;
  }
  const status = changed.get(file);
  if (status === undefined) {
    return true;
  }
  if (status !== "M") {
    return false;
  }
  changed.delete(file);
  const before = previousPluginVersion(pluginAt(from));
  return Boolean(
    before &&
    plugin &&
    (publishedVersion === undefined || before.version === publishedVersion) &&
    before.prefix === plugin.prefix &&
    before.suffix === plugin.suffix,
  );
}

// A bot bump can repair a stale version. When comparing against a published
// release, that repair must reach the installable-package comparison.
/** @param {string} source @param {string} from @param {string} to @param {string} [publishedVersion] */
export function versionOnly(source, from, to, publishedVersion) {
  const changed = versionChanges(source, from, to);
  if (!changed) {
    return false;
  }
  const target = manifestAt(source, to, "package.json");
  if (typeof target?.["version"] !== "string") {
    return false;
  }
  const targetVersion = target["version"];
  const targetLock = manifestAt(source, to, "package-lock.json");
  if (targetLock !== null && !hasMatchingLockVersion(targetLock, targetVersion)) {
    return false;
  }
  const plugins = pluginFiles(target, () => treeFileModes(source, to).keys());
  if (
    !plugins.every((file) =>
      pluginVersionOnly(source, from, to, targetVersion, file, changed, publishedVersion),
    )
  ) {
    return false;
  }
  return [...changed.keys()].every((file) => {
    if (file === "CHANGELOG.md" || changelogFragment(file)) {
      return true;
    }
    if (file !== "package.json" && file !== "package-lock.json") {
      return false;
    }
    const before = unversionedManifest(manifestAt(source, from, file), file);
    const after = unversionedManifest(file === "package.json" ? target : targetLock, file);
    return before !== null && before === after;
  });
}
