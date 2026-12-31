import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  appendGitHubOutput,
  GITHUB_API_VERSION,
  githubHeaders,
  parseJsonResponse,
} from "./github-actions.mjs";
import { readObject } from "./json-io.mjs";
import { run } from "./process.mjs";
import {
  errorMessage,
  FULL_SHA_PATTERN,
  isPositiveSafeInteger,
  isRecord,
  present,
  readArray,
  readRecord,
  records,
  string,
} from "./validation.mjs";
import { isolatedEnvironment } from "./workspace.mjs";
import { prepareHost } from "./hosts.mjs";
import {
  buildPackage,
  packageBuildPaths,
  packageDifference,
  packPackage,
  publishedTarball,
} from "./npm-package.mjs";
import {
  githubRelease,
  identity,
  isStableVersion,
  markedSource,
  newer,
  parseReleaseMarker,
  publishedIntegrity,
  registry,
  registryData,
  sourceMarker,
  versionParts,
} from "./npm-release-core.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @typedef {{sha:string,message:string}} Commit */
/** @typedef {{source:string,version:string}} Recovery */
/** @typedef {import("./fleet.mjs").FleetEntry & {npmPackage:string}} Channel */
/** @typedef {(sha:string)=>unknown} InspectCommit */
/** @typedef {{method?:string,body?:object,token?:string|undefined,paginate?:boolean}} RequestOptions */
import {
  formatVersion,
  git,
  isAncestor,
  manifestAt,
  stageVersion,
  treeFileModes,
  treeFragments,
  versionOnly,
} from "./npm-version-files.mjs";
const releaseSubject = /^chore\(release\): \S+(?: \(#\d+\))?(?:\r?\n|$)/;
const attemptTimeoutMs = 30_000;
/** @param {Recovery} recovery */
const supersessionMarker = ({ version, source }) =>
  `<!-- pi-npm-supersedes: ${version} ${source} -->`;
/** @param {string} manifestVersion @param {string[]} publishedVersions @param {string[]} tags */
function nextVersion(manifestVersion, publishedVersions, tags) {
  const versions = [
    manifestVersion,
    ...publishedVersions,
    ...tags.map((tag) => tag.replace(/^v/, "")),
  ].filter(isStableVersion);
  assert.ok(versions.length > 0, "No stable version available");
  const latest = versions.reduce((a, b) => (newer(b, a) ? b : a));
  const [major, minor, patch] = versionParts(latest);
  assert.ok(Number.isSafeInteger(patch + 1), "Version components exceed the safe integer range");
  return `${major}.${minor}.${patch + 1}`;
}

/** @param {string} source */
export function history(source, ref = "HEAD") {
  const fields = run("git", ["log", "--first-parent", "--format=%H%x00%B%x00", ref], {
    cwd: source,
    quiet: true,
  }).split("\0");
  const commits = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const sha = fields[index]?.trim();
    const message = fields[index + 1];
    if (present(sha) && message !== undefined) {
      commits.push({ sha, message });
    }
  }
  return commits;
}

/** @param {unknown} committer */
function trustedCommitter(committer) {
  return (
    committer === undefined ||
    committer === null ||
    (isRecord(committer) && (committer["login"] === "web-flow" || committer["type"] === "Bot"))
  );
}

/** @param {unknown} details @param {string} sha @param {string} [expectedBotLogin] */
function signedByBot(details, sha, expectedBotLogin) {
  return (
    isRecord(details) &&
    details["sha"] === sha &&
    isRecord(details["author"]) &&
    details["author"]["type"] === "Bot" &&
    (expectedBotLogin === undefined || details["author"]["login"] === expectedBotLogin) &&
    trustedCommitter(details["committer"]) &&
    isRecord(details["commit"]) &&
    isRecord(details["commit"]["verification"]) &&
    details["commit"]["verification"]["verified"] === true
  );
}
/** @param {Commit} commit @param {string|undefined} parent @param {InspectCommit} inspectCommit @param {string} [source] @param {string} [expectedBotLogin] */
export async function isVersionCommit(commit, parent, inspectCommit, source, expectedBotLogin) {
  const marked = markedSource(commit.message);
  if (marked === undefined || !releaseSubject.test(commit.message)) {
    return null;
  }
  if (!signedByBot(await inspectCommit(commit.sha), commit.sha, expectedBotLogin)) {
    return null;
  }
  if (present(source)) {
    const ancestry = git(source, ["rev-list", "--parents", "-1", commit.sha]);
    if (!present(parent) || ancestry !== `${commit.sha} ${parent}`) {
      return null;
    }
    if (!versionOnly(source, parent, commit.sha)) {
      return null;
    }
  }
  return { ...commit, source: marked };
}

/** @param {Commit[]} commits @param {InspectCommit} inspectCommit @param {string} source @param {string} expectedBotLogin */
async function versionCommit(commits, inspectCommit, source, expectedBotLogin) {
  for (const [index, commit] of commits.entries()) {
    const found = await isVersionCommit(
      commit,
      commits[index + 1]?.sha,
      inspectCommit,
      source,
      expectedBotLogin,
    );
    if (found) {
      return found;
    }
  }
  return null;
}

// Only a successful comparison can skip a release or supply the formatter's dependencies.
/** @param {string} source @param {string} main @param {Record<string,unknown>} published @param {string} root */
async function comparePublishedPackage(source, main, published, root) {
  try {
    const env = isolatedEnvironment(root);
    const tarball = await publishedTarball(published, root);
    git(source, ["switch", "--force", "--detach", main]);
    assert.equal(
      git(source, ["status", "--porcelain"]),
      "",
      "The main checkout has uncommitted files",
    );
    const { development, officialHost } = packageBuildPaths(root);
    await buildPackage(
      source,
      development,
      await prepareHost(officialHost, "official", "latest", env),
      env,
    );
    const candidate = join(root, packPackage(development, root, env).filename);
    const difference = packageDifference(candidate, tarball, join(root, "packed"), env);
    if (difference !== null) {
      console.log(
        `Main changes the published ${string(published["name"])}@${string(published["version"])}: ${difference}`,
      );
    }
    return { unchanged: difference === null, modules: join(development, "node_modules") };
  } catch (error) {
    console.log(
      `Could not compare main with the published package, so it is released as a change: ${errorMessage(error)}`,
    );
    return { unchanged: false, modules: undefined };
  }
}

/** @param {string} path */
function githubUrl(path) {
  const url = /^https?:\/\//i.test(path)
    ? path
    : `https://api.github.com/repos/${process.env["GITHUB_REPOSITORY"] ?? ""}/${path}`;
  const parsed = URL.parse(url);
  assert.ok(parsed === null || secureGitHubUrl(parsed), "GitHub requests require HTTPS");
  return url;
}
/** @param {string} parameters */
function isNextLink(parameters) {
  for (const [, name, value] of parameters.matchAll(
    /;\s*([^\s;=]+)(?:\s*=\s*("(?:\\.|[^"\\])*"|[^\s;]+))?/g,
  )) {
    if (name?.toLowerCase() === "rel") {
      return (value ?? "").replace(/^"|"$/g, "").toLowerCase().split(/\s+/).includes("next");
    }
  }
  return false;
}

/** @param {Response} response @param {URL} current @param {URL} initial */
function nextPage(response, current, initial) {
  const links = response.headers.get("link") ?? "";
  // A comma inside a URI reference or a quoted parameter is not a link separator.
  for (const [, href, parameters] of links.matchAll(/<([^>]*)>((?:[^,"<]|"(?:\\.|[^"\\])*")*)/g)) {
    if (!isNextLink(parameters ?? "")) {
      continue;
    }
    const next = URL.parse(href ?? "", current.href);
    assert.ok(
      next !== null &&
        next.origin === initial.origin &&
        secureGitHubUrl(next) &&
        next.username === "" &&
        next.password === "",
      "Invalid GitHub pagination link: expected the initial origin without credentials",
    );
    next.hash = "";
    return next.href;
  }
  return null;
}

/** @param {URL} url */
function secureGitHubUrl(url) {
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  );
}

/** @param {string} token @param {boolean} [hasBody] */
function apiHeaders(token, hasBody = false) {
  /** @type {Record<string, string>} */
  const headers = {
    ...githubHeaders(token),
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}
/** @param {string} path @param {RequestOptions} [options] */
export async function request(
  path,
  { method = "GET", body, token = process.env["RELEASE_GH_TOKEN"], paginate = false } = {},
) {
  assert.ok(present(token), "GitHub token is missing");
  /** @type {string|null} */
  let url = githubUrl(path);
  const initial = URL.parse(url);
  const visited = new Set();
  /** @type {unknown[]} */
  const pages = [];
  /** @type {import("./release-fetch.mjs").ReleaseFetchOptions} */
  const options = {
    method,
    headers: apiHeaders(token, body !== undefined),
    attemptTimeoutMs,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  do {
    const current = URL.parse(url);
    if (paginate && current !== null) {
      current.hash = "";
      assert.ok(!visited.has(current.href), "GitHub pagination link repeats a visited URL");
      assert.ok(visited.size < 50, "GitHub pagination exceeded 50 pages");
      visited.add(current.href);
    }
    const response = await releaseFetch("GitHub", url, options);
    assert.ok(current !== null && initial !== null);
    assert.ok(
      response.ok,
      `GitHub ${method} ${current.origin}${current.pathname}: HTTP ${response.status}`,
    );
    const text = await response.text();
    if (text !== "" || (paginate && response.status === 200)) {
      pages.push(parseJsonResponse("GitHub", method, current, response.status, text));
    }
    url = paginate ? nextPage(response, current, initial) : null;
  } while (url !== null);
  return paginate ? pages.flat() : pages[0];
}

/** @param {string} sha */
async function fastForwardMain(sha) {
  const token = process.env["RELEASE_GH_TOKEN"];
  assert.ok(present(token), "GitHub token is missing");
  const url = githubUrl("git/refs/heads/main");
  const response = await releaseFetch("GitHub", url, {
    method: "PATCH",
    attemptTimeoutMs,
    preserveErrorBody: true,
    headers: apiHeaders(token, true),
    body: JSON.stringify({ sha, force: false }),
  });
  if (response.ok) {
    await response.body?.cancel();
    return true;
  }
  const parsed = new URL(url);
  if (response.status === 422) {
    const body = parseJsonResponse(
      "GitHub",
      "PATCH",
      parsed,
      response.status,
      await response.text(),
    );
    const message = isRecord(body) ? body["message"] : undefined;
    if (typeof message === "string" && /not a fast[- ]forward/i.test(message)) {
      return false;
    }
    const detail = typeof message === "string" ? message.replace(/\p{Cc}+/gu, " ").trim() : "";
    assert.fail(
      `GitHub PATCH ${parsed.origin}${parsed.pathname}: HTTP 422${detail !== "" ? `: ${detail}` : ""}`,
    );
  }
  assert.fail(`GitHub PATCH ${parsed.origin}${parsed.pathname}: HTTP ${response.status}`);
}

/** @param {Channel} entry @param {string} repository */
async function npmMetadata(entry, repository) {
  const url = new URL(encodeURIComponent(entry.npmPackage), registry);
  const response = await releaseFetch("npm", url, { attemptTimeoutMs });
  assert.ok(response.ok, `Owned npm package metadata: HTTP ${response.status}`);
  const data = registryData(
    parseJsonResponse("npm", "GET", url, response.status, await response.text()),
    entry.npmPackage,
  );
  assert.ok(
    data.latest !== undefined && isRecord(data.versions[data.latest]),
    "npm latest metadata is missing",
  );
  identity(entry, repository, readRecord(data.versions[data.latest]));
  return { latest: data.latest, versions: data.versions };
}

/** @param {string} sha @param {string} [token] */
async function releaseRuns(sha, token) {
  const pages = await request(
    `actions/workflows/npm-release.yml/runs?head_sha=${sha}&branch=main&per_page=100`,
    { token, paginate: true },
  );
  return records(pages)
    .flatMap((page) => records(page["workflow_runs"]))
    .filter(
      (item) =>
        item["head_sha"] === sha &&
        item["head_branch"] === "main" &&
        typeof item["event"] === "string" &&
        ["push", "schedule", "workflow_dispatch"].includes(item["event"]),
    );
}

/** @param {Record<string,unknown>} item */
function runId(item) {
  const { id } = item;
  assert.ok(isPositiveSafeInteger(id), "Invalid npm release run ID");
  return id;
}

/** @param {string} sha @param {string} main @param {boolean} draft */
async function rerunRelease(sha, main, draft, publishedDraft = false) {
  const event = process.env["GITHUB_EVENT_NAME"];
  const workflowRunFinalize = event === "workflow_run" && publishedDraft;
  if (!["schedule", "workflow_dispatch"].includes(event ?? "") && !workflowRunFinalize) {
    return;
  }
  const token = process.env["GH_TOKEN"];
  const runs = await releaseRuns(sha, token);
  const releaseRun = runs.find((item) => item["status"] !== "completed") ?? runs[0];
  if (!releaseRun) {
    if (workflowRunFinalize) {
      return;
    }
    assert.ok(
      !draft || sha === main,
      `No original release run remains for draft ${sha}; a main dispatch cannot reproduce its provenance`,
    );
    await request("actions/workflows/npm-release.yml/dispatches", {
      method: "POST",
      body: { ref: "main" },
      token,
    });
    console.log(`Dispatched npm release on main; no run exists for ${sha}`);
  } else {
    const id = runId(releaseRun);
    if (releaseRun["status"] === "completed") {
      await retryCandidate(releaseRun, id, sha, workflowRunFinalize, token);
    } else {
      const status = typeof releaseRun["status"] === "string" ? releaseRun["status"] : "pending";
      console.log(`npm release run ${id} is ${status}`);
    }
  }
}
/** @param {Record<string,unknown>} releaseRun @param {number} id @param {string} sha @param {boolean} workflowRunFinalize @param {string|undefined} token */
async function retryCandidate(releaseRun, id, sha, workflowRunFinalize, token) {
  if (workflowRunFinalize) {
    const attempt = releaseRun["run_attempt"] === undefined ? 1 : releaseRun["run_attempt"];
    if (releaseRun["conclusion"] !== "failure" || !isPositiveSafeInteger(attempt) || attempt >= 3) {
      return;
    }
  }
  const pages = await request(`actions/runs/${id}/artifacts?per_page=100`, {
    token,
    paginate: true,
  });
  const candidate = records(pages)
    .flatMap((page) => records(page["artifacts"]))
    .some(
      (artifact) => artifact["name"] === `npm-candidate-${sha}` && artifact["expired"] !== true,
    );
  if (workflowRunFinalize && !candidate) {
    return;
  }
  const retry = releaseRun["conclusion"] === "failure" && candidate ? "rerun-failed-jobs" : "rerun";
  if (retry === "rerun") {
    requirePinnedRerun(releaseRun, id);
  }
  await request(`actions/runs/${id}/${retry}`, { method: "POST", token });
  console.log(`Requested ${retry} for npm release run ${id}`);
}

// A full rerun resolves branches again; retrying failed jobs retains the original workflow SHAs.
/** @param {Record<string, unknown>} releaseRun @param {number} id */
function requirePinnedRerun(releaseRun, id) {
  const shared = records(releaseRun["referenced_workflows"] ?? []).filter(
    ({ path }) =>
      typeof path === "string" && /^fitchmultz\/\.github\/\.github\/workflows\//i.test(path),
  );
  const sha = shared[0]?.["sha"];
  assert.ok(
    typeof sha === "string" &&
      FULL_SHA_PATTERN.test(sha) &&
      shared.every(
        (workflow) => workflow["sha"] === sha && string(workflow["path"]).endsWith(`@${sha}`),
      ),
    `Cannot fully rerun release ${id} without a single immutable automation revision. For an unpublished failure, pin the workflows on main and dispatch npm-version.yml with supersede-version and supersede-source.`,
  );
}

/** @param {string} source @param {string} tree @param {string} file */
function committedBlob(source, tree, file) {
  const result = spawnSync("git", ["show", `${tree}:${file}`], {
    cwd: source,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
  });
  if (result.error) {
    throw result.error;
  }
  const detail = `${result.signal ?? String(result.status)}: ${result.stderr.toString().trim()}`;
  assert.equal(result.signal, null, `Could not read committed blob ${file}: ${detail}`);
  assert.equal(result.status, 0, `Could not read committed blob ${file}: ${detail}`);
  return result.stdout.toString("base64");
}

/** @param {string} source @param {string} ref */
function requiredManifest(source, ref) {
  const manifest = manifestAt(source, ref, "package.json");
  assert.ok(manifest !== null, `${ref}:package.json is missing`);
  return manifest;
}

/** @param {string} source @param {string} main @param {string} message @param {string[]} versionFiles @param {string[]} deletedPaths @param {string} localTree */
async function publishSignedCommit(source, main, message, versionFiles, deletedPaths, localTree) {
  const baseCommit = readRecord(await request(`git/commits/${main}`));
  const baseTree = readRecord(baseCommit["tree"]);
  assert.match(string(baseTree["sha"] ?? ""), FULL_SHA_PATTERN, "Could not inspect main tree SHA");
  const tree = [];
  const modes = treeFileModes(source, localTree, versionFiles);
  for (const file of versionFiles) {
    const mode = string(modes.get(file), `Missing release file in the local tree: ${file}`);
    const blob = readRecord(
      await request("git/blobs", {
        method: "POST",
        body: { content: committedBlob(source, localTree, file), encoding: "base64" },
      }),
    );
    const blobSha = string(blob["sha"] ?? "");
    assert.match(blobSha, FULL_SHA_PATTERN, `Could not upload ${file} blob`);
    tree.push({ path: file, mode, type: "blob", sha: blobSha });
  }
  for (const path of deletedPaths) {
    tree.push({ path, mode: "100644", type: "blob", sha: null });
  }
  const createdTree = readRecord(
    await request("git/trees", {
      method: "POST",
      body: { base_tree: baseTree["sha"], tree },
    }),
  );
  assert.equal(
    createdTree["sha"],
    localTree,
    "Remote release tree differs from local version tree",
  );
  const createdCommit = readRecord(
    await request("git/commits", {
      method: "POST",
      body: { message, tree: createdTree["sha"], parents: [main] },
    }),
  );
  assert.equal(
    readRecord(createdCommit["verification"] ?? {})["verified"],
    true,
    "GitHub did not sign the automatic version commit",
  );
  const sha = string(createdCommit["sha"], "GitHub did not return a signed commit SHA");
  assert.match(sha, FULL_SHA_PATTERN, "GitHub did not return a valid signed commit SHA");
  const updated = await fastForwardMain(sha);
  return { updated, sha };
}

/** @typedef {{source:string,entry:Channel,repository:string,appSlug:string,recovery:Recovery|undefined}} VersionRequest */
/** @param {VersionRequest} options */
async function reconcile({ source, entry, repository, appSlug, recovery }) {
  using home = mkdtempDisposableSync(join(tmpdir(), "npm-version-git-"));
  /** @type {NodeJS.ProcessEnv} */
  const appEnv = {
    ...process.env,
    HOME: home.path,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  /** @param {string[]} args */
  const scopedGit = (args) => git(source, args, { env: appEnv });
  /** @param {string} sha */
  const inspectCommit = (sha) => request(`commits/${sha}`, { token: process.env["GH_TOKEN"] });
  const expectedBotLogin = `${appSlug}[bot]`;
  scopedGit(["config", "user.name", expectedBotLogin]);
  scopedGit(["config", "user.email", `${expectedBotLogin}@users.noreply.github.com`]);

  for (let attempt = 1; attempt <= 3; attempt++) {
    const advanced = await reconcileMain();
    if (advanced === undefined) {
      return;
    }
    console.log(
      `Main advanced past ${advanced} before fast-forward (attempt ${attempt}/3); retrying`,
    );
  }
  throw new Error("Main advanced concurrently across 3 version commit attempts");
  async function reconcileMain() {
    git(source, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main", "--tags"]);
    const main = git(source, ["rev-parse", "refs/remotes/origin/main"]);
    const caller = process.env["GITHUB_SHA"] ?? "";
    assert.match(caller, FULL_SHA_PATTERN, "Expected the caller commit in GITHUB_SHA");
    // A queued job may see newer package changes, but must not bump under a superseded caller.
    assert.equal(
      git(source, [
        "diff",
        "--name-only",
        caller,
        main,
        "--",
        ".github/workflows/npm-version.yml",
        ".github/workflows/npm-release.yml",
      ]),
      "",
      "Release workflows changed on main. Run npm-version.yml again from current main.",
    );
    const commits = history(source, "refs/remotes/origin/main");
    const latestBump = await versionCommit(commits, inspectCommit, source, expectedBotLogin);
    const data = await npmMetadata(entry, repository);
    // GitHub lists draft releases only to tokens with push access, so this read uses the release App token.
    const releases = readArray(await request("releases?per_page=100", { paginate: true })).map(
      githubRelease,
    );

    /** @param {Recovery} replacement */
    async function validateRecovery(replacement) {
      assert.ok(
        latestBump && latestBump.sha === replacement.source,
        "Supersession source does not match the latest automatic version",
      );
      const manifest = identity(entry, repository, requiredManifest(source, latestBump.sha));
      assert.ok(
        manifest.version === replacement.version,
        "Supersession version does not match the latest automatic version",
      );
      assert.ok(
        data.versions[replacement.version] === undefined,
        "Supersession version is already published on npm; reconcile its original release",
      );
      assert.ok(
        !releases.some(
          (release) => release.tag_name === `v${replacement.version}` && !release.draft,
        ),
        "Supersession version is already published on GitHub",
      );
      await checkFailedRun(replacement.source);
      assert.notEqual(
        main,
        replacement.source,
        "Supersession requires fixed main after the failed automatic version",
      );
      console.log(
        `Superseding unpublished ${entry.npmPackage}@${replacement.version} from ${replacement.source}; preserving its release records`,
      );
    }
    /** @param {Commit & {source:string}} bump */
    async function previousBump(bump) {
      const bumpManifest = identity(entry, repository, requiredManifest(source, bump.sha));
      const releasedVersion = bumpManifest.version;
      const matching = releases.filter(
        (item) => item.tag_name === `v${releasedVersion}` && !item.prerelease,
      );
      const release = matching.find((item) => !item.draft) ?? matching[0];
      const published = data.versions[releasedVersion];
      const marker = parseReleaseMarker(release?.body);
      const released = marker?.source;
      const matches = marker !== undefined && marker.integrity === publishedIntegrity(published);
      if (release && !release.draft) {
        assert.ok(
          matches &&
            released !== undefined &&
            releaseVerified(released, bump, release.body, releasedVersion),
          `Published GitHub release v${releasedVersion} does not match its npm bytes, source, or tag`,
        );
        return { released, releasedVersion };
      }
      console.log(
        `Waiting for ${entry.npmPackage}@${releasedVersion} to complete on npm and GitHub`,
      );
      const draft = release?.draft === true;
      await rerunRelease(released ?? bump.sha, main, draft, draft && matches);
      return null;
    }
    /** @param {string} released @param {Commit & {source:string}} bump @param {string} body @param {string} version */
    function releaseVerified(released, bump, body, version) {
      return (
        markedSource(body) === bump.source &&
        git(source, ["tag", "--list", `v${version}`]) === `v${version}` &&
        git(source, ["rev-parse", `refs/tags/v${version}^{commit}`]) === released &&
        isAncestor(source, bump.sha, released) &&
        isAncestor(source, released, main)
      );
    }
    async function releaseBaseline() {
      if (recovery) {
        await validateRecovery(recovery);
      } else if (latestBump) {
        return previousBump(latestBump);
      }
      const releasedVersion = data.latest;
      const tag = `v${releasedVersion}`;
      assert.ok(
        releases.some(
          (release) => release.tag_name === tag && !release.draft && !release.prerelease,
        ),
        `Latest npm version ${releasedVersion} has no published GitHub release`,
      );
      const released = git(source, ["rev-parse", `refs/tags/${tag}^{commit}`]);
      const tagged = identity(entry, repository, requiredManifest(source, released));
      assert.ok(
        tagged.version === releasedVersion,
        "Latest npm version and GitHub tag manifest differ",
      );
      return { released, releasedVersion };
    }
    const baseline = await releaseBaseline();
    // Release completion can finalize a draft, but queued changes wait for the next batch.
    if (!baseline || process.env["GITHUB_EVENT_NAME"] === "workflow_run") {
      return;
    }
    const { released, releasedVersion } = baseline;
    if (!recovery && versionOnly(source, released, main, releasedVersion)) {
      console.log(`Main has nothing to release since v${releasedVersion}`);
      return;
    }

    const cursor = commits.findIndex((commit) => commit.sha === released);
    assert.ok(cursor >= 0, "The latest release is not on main's first-parent history");
    async function selectSource() {
      if (recovery) {
        return main;
      }
      if (!latestBump && cursor > 0) {
        const installed = git(source, [
          "log",
          "--first-parent",
          "--diff-filter=A",
          "-1",
          "--format=%H",
          main,
          "--",
          ".github/workflows/npm-version.yml",
        ]);
        const installation = commits.findIndex((commit) => commit.sha === installed);
        assert.ok(
          installation >= 0,
          "The version workflow is missing from main's first-parent history",
        );
        if (installation < cursor) {
          return installed;
        }
      }
      return firstChange();
    }
    async function firstChange() {
      for (let index = cursor - 1; index >= 0; index--) {
        const commit = commits[index];
        assert.ok(commit);
        if (
          !(await isVersionCommit(
            commit,
            commits[index + 1]?.sha,
            inspectCommit,
            source,
            expectedBotLogin,
          ))
        ) {
          return commit.sha;
        }
      }
      return null;
    }
    const selected = await selectSource();
    if (selected === null) {
      console.log("Main has no unreleased source commits");
      return;
    }
    assert.ok(isAncestor(source, selected, main), "Release source is not an ancestor of main");

    if (recovery) {
      return commitVersion(selected, releasedVersion, undefined);
    }
    using packageRoot = mkdtempDisposableSync(join(tmpdir(), "npm-version-package-"));
    const comparison = await comparePublishedPackage(
      source,
      main,
      readRecord(data.versions[releasedVersion]),
      packageRoot.path,
    );
    if (comparison.unchanged) {
      console.log(`Main builds the package published as v${releasedVersion}; nothing to release`);
      return;
    }
    return await commitVersion(selected, releasedVersion, comparison.modules);

    /** @param {string} selectedSource @param {string} previousVersion @param {string | undefined} modules */
    async function commitVersion(selectedSource, previousVersion, modules) {
      scopedGit(["switch", "--force", "--detach", main]);
      const manifest = identity(entry, repository, readObject(join(source, "package.json")));
      const tags = scopedGit(["tag", "--list"]).split("\n").filter(Boolean);
      const version = nextVersion(manifest.version, Object.keys(data.versions), tags);
      const notes = await releaseNotes(version);
      /** @param {string} next */
      async function releaseNotes(next) {
        const generated = await request("releases/generate-notes", {
          method: "POST",
          body: {
            tag_name: `v${next}`,
            target_commitish: main,
            previous_tag_name: `v${previousVersion}`,
          },
        });
        const body = string(readRecord(generated)["body"] ?? "").trim();
        assert.ok(body !== "", "Generated release notes are empty");
        const subject = git(source, ["show", "-s", "--format=%s", selectedSource]);
        const replacement = recovery
          ? `- Supersedes unpublished ${recovery.version} from ${recovery.source}. Includes all changes since v${previousVersion}; the original release records remain unchanged.\n\n`
          : "";
        return `${replacement}- ${subject} ([${selectedSource.slice(0, 7)}](https://github.com/${repository}/commit/${selectedSource}))\n\n${body}`;
      }
      const fragments = treeFragments(source, "HEAD");
      const versionFiles = stageVersion(source, {
        version,
        notes,
        date: new Date().toISOString().slice(0, 10),
        supersededVersion: recovery?.version,
        fragmentNotes: fragments.notes,
      });
      if (fragments.paths.length > 0) {
        scopedGit(["--literal-pathspecs", "rm", "-q", "--", ...fragments.paths]);
      }
      formatVersion(source, modules);
      scopedGit(["--literal-pathspecs", "add", "--", ...versionFiles]);
      const message = `chore(release): ${version}\n\n${sourceMarker(selectedSource)}${recovery ? `\n\n${supersessionMarker(recovery)}` : ""}`;
      scopedGit(["commit", "-m", message]);
      assert.ok(
        versionOnly(source, main, "HEAD"),
        "Automatic version commit changed non-version files",
      );
      const localTree = scopedGit(["rev-parse", "HEAD^{tree}"]);
      const published = await publishSignedCommit(
        source,
        main,
        message,
        versionFiles,
        fragments.paths,
        localTree,
      );
      if (published.updated) {
        git(source, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
        appendGitHubOutput({ commit: published.sha, version, source: selectedSource });
        console.log(
          `Committed ${entry.npmPackage}@${version} (${published.sha}) on main for ${selectedSource}`,
        );
        return;
      }
      return main;
    }
  }
}

/** @param {string} source */
async function checkFailedRun(source) {
  const token = process.env["GH_TOKEN"];
  const runs = await releaseRuns(source, token);
  const [original] = runs;
  const message = "Supersession requires a failed or skipped-publish original main release run";
  assert.ok(
    original &&
      runs.every((item) => item["status"] === "completed") &&
      (original["conclusion"] === "failure" || original["conclusion"] === "success"),
    message,
  );
  for (const item of runs) {
    const response = await request(`actions/runs/${runId(item)}/jobs?filter=all&per_page=100`, {
      token,
      paginate: true,
    });
    const publish = records(response)
      .flatMap((page) => records(page["jobs"]))
      .filter((job) => job["status"] === "completed" && isPublishJob(job["name"]));
    assert.ok(!publish.some((job) => job["conclusion"] === "success"), message);
    if (item === original && original["conclusion"] === "success") {
      assert.ok(
        publish.some((job) => job["conclusion"] === "skipped"),
        message,
      );
    }
  }
}

/** @param {unknown} name */
function isPublishJob(name) {
  return typeof name === "string" && (name === "publish" || name.endsWith(" / publish"));
}

async function versionCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: "string" },
      "app-slug": { type: "string" },
      "package-qualified": { type: "boolean", default: false },
      "supersede-version": { type: "string" },
      "supersede-source": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(`Usage:
  npm-version.mjs reconcile --source PATH --app-slug APP [--package-qualified]
    [--supersede-version X.Y.Z --supersede-source FAILED_VERSION_COMMIT_SHA]
  npm-version.mjs -h | --help

Version automation runs only in GitHub Actions on main. It compares main against the
published npm tarball and commits a GitHub-signed version, lockfile, changelog, and
declared chord.plugins manifest update directly onto main when installable package contents
changed. Supersession requires an operator workflow_dispatch of the trusted npm-version.yml
caller to advance past a failed, npm-unpublished version while preserving release records.

Required environment: GITHUB_ACTIONS, GITHUB_REF, GITHUB_SHA, GITHUB_REPOSITORY, GITHUB_EVENT_NAME,
GH_TOKEN, and RELEASE_GH_TOKEN. Supersession also requires GITHUB_WORKFLOW_REF.
Exit codes: 0 on success (including no change) or help, 1 on error.`);
    return;
  }
  assert.ok(positionals.length === 1 && positionals[0] === "reconcile", "Choose reconcile");
  assert.equal(
    process.env["GITHUB_ACTIONS"],
    "true",
    "Version automation only runs in GitHub Actions",
  );
  assert.equal(
    process.env["GITHUB_REF"],
    "refs/heads/main",
    "Version automation only runs from main",
  );
  const repository = process.env["GITHUB_REPOSITORY"] ?? "";
  let recovery;
  if (values["supersede-version"] !== undefined || values["supersede-source"] !== undefined) {
    assert.ok(
      present(values["supersede-version"]) && present(values["supersede-source"]),
      "Supersession requires both --supersede-version and --supersede-source",
    );
    versionParts(values["supersede-version"]);
    assert.match(
      values["supersede-source"],
      FULL_SHA_PATTERN,
      "Supersession requires an exact failed version commit SHA",
    );
    assert.equal(
      process.env["GITHUB_EVENT_NAME"],
      "workflow_dispatch",
      "Supersession requires an operator workflow_dispatch",
    );
    assert.equal(
      process.env["GITHUB_WORKFLOW_REF"],
      `${repository}/.github/workflows/npm-version.yml@refs/heads/main`,
      "Supersession requires the trusted npm-version.yml caller on main",
    );
    recovery = { version: values["supersede-version"], source: values["supersede-source"] };
  }
  const entry = fleet.find((item) => `fitchmultz/${item.repo}` === repository);
  assert.ok(entry?.npmRelease === "automatic", "Repository has no automatic npm release channel");
  assert.ok(
    !entry.releaseQualification || values["package-qualified"],
    `${repository} requires its package-specific release qualification before automatic versioning`,
  );
  assert.ok(
    present(values.source) && present(values["app-slug"]),
    "reconcile requires --source and --app-slug",
  );
  await reconcile({
    source: resolve(values.source),
    entry,
    repository,
    appSlug: values["app-slug"],
    recovery,
  });
}

if (import.meta.main) {
  try {
    await versionCli();
  } catch (error) {
    console.error(error);
    if (process.exitCode === undefined || process.exitCode === 0) {
      process.exitCode = 1;
    }
  }
}
