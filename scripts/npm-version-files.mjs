import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isolatedEnvironment,
  readObject,
  readRecord,
  present,
  run,
  stageSource,
  isRecord,
} from "./common.mjs";
import { changelogFragment } from "./npm-package.mjs";
import { versionParts } from "./npm-release-core.mjs";
/** @typedef {{version:string,notes:string,date:string,supersededVersion:string|undefined,fragmentNotes:string[]}} ReleaseNotes */
const pendingStart = "<!-- npm-release:unreleased:start -->";
const pendingEnd = "<!-- npm-release:unreleased:end -->";
const carriedStart = "<!-- npm-release:carried:start -->";
const carriedEnd = "<!-- npm-release:carried:end -->";
export const versionFiles = ["package.json", "package-lock.json", "CHANGELOG.md"];

// Note content nests under its version heading; a level-2 heading would end the version section.
/** @param {string} text */
function nestHeading(text) {
  return text.trim().replace(/^##[ \t]+/gm, "### ");
}

/** @param {string} generated */
function nestNotes(generated) {
  const notes = nestHeading(generated);
  assert.ok(notes !== "", "Generated release notes are empty");
  return notes;
}

/** @param {string[]} paths */
function sortPaths(paths) {
  return [...paths].sort();
}

/** @param {string} source @param {string} ref */
export function treeFragments(source, ref) {
  const listed = spawnSync("git", ["ls-tree", "-z", ref, "--", "changelog.d/"], {
    cwd: source,
    encoding: "utf8",
  });
  if (listed.error) {
    throw listed.error;
  }
  assert.equal(listed.status, 0, `Could not inspect changelog.d at ${ref}`);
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
        return type === "blob" && mode !== "120000" && changelogFragment(path) ? [path] : [];
      }),
  );
  const notes = paths
    .map((path) => nestHeading(git(source, ["show", `${ref}:${path}`])))
    .filter(Boolean);
  return { paths, notes };
}

/** @param {string} text @param {RegExp} heading */
function changelogSection(text, heading) {
  const matches = [...text.matchAll(heading)];
  assert.ok(matches.length <= 1, "Expected at most one matching changelog section");
  if (!matches[0]) {
    return null;
  }
  const start = matches[0].index;
  const headerEnd = start + matches[0][0].length;
  const next = /^##[ \t]+/m.exec(text.slice(headerEnd));
  const end = next ? headerEnd + next.index : text.length;
  return { start, end, heading: matches[0][0], body: text.slice(headerEnd, end).trim() };
}

/** @param {string} version */
function versionHeadingPattern(version) {
  return new RegExp(
    `^##[ \\t]+\\[?v?${version.replaceAll(".", "\\.")}\\]?(?:[ \\t].*)?\\r?$`,
    "gm",
  );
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
  return { start, end, body: release.slice(start + startMarker.length, end).trim() };
}

/** @param {string} changelog @param {string} supersededVersion */
function carryNotes(changelog, supersededVersion) {
  const section = changelogSection(changelog, versionHeadingPattern(supersededVersion));
  assert.ok(section, "The superseded version changelog section is missing");
  const previous =
    section.body.includes(carriedStart) || section.body.includes(carriedEnd)
      ? noteBlock(section.body, carriedStart, carriedEnd).body
      : "";
  return [previous, noteBlock(section.body).body].filter(Boolean).join("\n\n");
}
/** @param {string} changelog @param {ReleaseNotes} release */
function versionChangelog(
  changelog,
  { version, notes: generated, date, supersededVersion, fragmentNotes },
) {
  versionParts(version);
  const notes = nestNotes(generated);
  const carried = supersededVersion === undefined ? "" : carryNotes(changelog, supersededVersion);
  const releaseNotes = [carried !== "" ? `${carriedStart}\n${carried}\n${carriedEnd}` : "", notes]
    .filter(Boolean)
    .join("\n\n");
  const unreleased = /^##[ \t]+\[?Unreleased\]?(?:[ \t].*)?\r?$/im.exec(changelog);
  if (unreleased) {
    const start = unreleased.index + unreleased[0].length;
    const next = /^##[ \t]+/m.exec(changelog.slice(start));
    const end = next ? start + next.index : changelog.length;
    const pending = [changelog.slice(start, end).trim(), ...fragmentNotes]
      .filter(Boolean)
      .join("\n\n");
    const body = `${pendingStart}\n${pending !== "" ? `${pending}\n` : ""}${pendingEnd}\n\n${releaseNotes}`;
    return `${changelog.slice(0, start)}\n\n## ${version} - ${date}\n\n${body}\n\n${changelog.slice(end)}`;
  }
  const pending = fragmentNotes.filter(Boolean).join("\n\n");
  const heading = /^##[ \t]+/m.exec(changelog);
  const position = heading?.index ?? changelog.length;
  const prefix = changelog.slice(0, position).trimEnd();
  return `${prefix}\n\n## ${version} - ${date}\n\n${pendingStart}\n${pending !== "" ? `${pending}\n` : ""}${pendingEnd}\n\n${releaseNotes}\n\n${changelog.slice(position)}`;
}

/** @param {string} source @param {string} version */
function setVersion(source, version) {
  const root = mkdtempSync(join(tmpdir(), "npm-version-"));
  try {
    const env = isolatedEnvironment(root);
    run(
      "npm",
      ["version", version, "--no-git-tag-version", "--ignore-scripts", "--allow-same-version"],
      { cwd: source, env },
    );
    const manifest = readObject(join(source, "package.json"));
    assert.equal(manifest.version, version);
    const lock = readObject(join(source, "package-lock.json"));
    assert.equal(lock.version, version, "npm did not update the lockfile version");
    assert.equal(
      readRecord(readRecord(lock.packages)[""]).version,
      version,
      "npm did not update the lockfile root version",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {string} source @param {ReleaseNotes} release */
export function stageVersion(source, release) {
  const { version } = release;
  setVersion(source, version);
  const path = join(source, "CHANGELOG.md");
  writeFileSync(path, versionChangelog(readFileSync(path, "utf8"), release));
}

/** @param {string} source @param {string} [modules] */
export function formatVersion(source, modules) {
  if (!present(readRecord(readObject(join(source, "package.json")).scripts ?? {}).format)) {
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "npm-version-format-"));
  try {
    const env = isolatedEnvironment(root);
    const staged = join(root, "source");
    stageSource(source, staged);
    // The comparison ends with a locked install. Move only that install into
    // the clean formatting checkout, never the build output or host overrides.
    if (modules !== undefined && existsSync(modules)) {
      renameSync(modules, join(staged, "node_modules"));
    } else {
      run("npm", ["ci", "--ignore-scripts"], { cwd: staged, env });
    }
    run("npm", ["run", "format"], { cwd: staged, env });
    for (const file of versionFiles) {
      copyFileSync(join(staged, file), join(source, file));
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 1000 });
  }
}

/** @param {string} source @param {string[]} args @param {import("./common.mjs").RunOptions} [options] */
export function git(source, args, options = {}) {
  return run("git", args, { cwd: source, quiet: true, ...options }).trim();
}

/** @param {string} source @param {string} ancestor @param {string} descendant */
export function isAncestor(source, ancestor, descendant) {
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], {
    cwd: source,
    stdio: "ignore",
  });
  if (result.error) {
    throw result.error;
  }
  assert.ok(result.status === 0 || result.status === 1, "Could not compare source ancestry");
  return result.status === 0;
}

// True when two commits differ only in the version metadata a release commit writes, so a release would change nothing.
/** @param {string} source @param {string} from @param {string} to */
export function versionOnly(source, from, to) {
  return git(source, ["diff", "--name-only", from, to])
    .split("\n")
    .filter(Boolean)
    .every((file) => {
      if (file === "CHANGELOG.md" || changelogFragment(file)) {
        return true;
      }
      if (file !== "package.json" && file !== "package-lock.json") {
        return false;
      }
      /** @param {string} commit */
      const unversioned = (commit) => {
        const exists = spawnSync("git", ["cat-file", "-e", `${commit}:${file}`], {
          cwd: source,
          stdio: "ignore",
        });
        if (exists.status !== 0) {
          return null;
        }
        const manifest = readRecord(JSON.parse(git(source, ["show", `${commit}:${file}`])));
        delete manifest.version;
        if (isRecord(manifest.packages) && isRecord(manifest.packages[""])) {
          delete manifest.packages[""].version;
        }
        // Preserve key insertion order so semantic reorders such as package.json `exports` conditions are detected.
        return JSON.stringify(manifest);
      };
      const before = unversioned(from);
      return before !== null && before === unversioned(to);
    });
}
