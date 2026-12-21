import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  isolatedEnvironment,
  readRecord,
  present,
  readObject,
  readArray,
  records,
  isRecord,
  string,
  errorMessage,
  run,
} from "./common.mjs";
import { prepareHost } from "./hosts.mjs";
import { buildPackage, packageDifference, packPackage, publishedTarball } from "./npm-package.mjs";
import {
  registryData,
  publishedIntegrity,
  githubRelease,
  identity,
  markedSource,
  newer,
  registry,
  sourceMarker,
  versionParts,
} from "./npm-release-core.mjs";
import { releaseFetch } from "./release-fetch.mjs";

/** @typedef {{sha:string,message:string}} Commit */
/** @typedef {{source:string,version:string}} Recovery */
/** @typedef {import("./common.mjs").FleetEntry & {npmPackage:string}} Channel */
/** @typedef {(sha:string)=>unknown} InspectCommit */
/** @typedef {{method?:string,body?:object,token?:string|undefined,paginate?:boolean}} RequestOptions */
import {
  versionFiles,
  treeFragments,
  stageVersion,
  formatVersion,
  git,
  isAncestor,
  versionOnly,
} from "./npm-version-files.mjs";
const stable = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const releaseSubject = /^chore\(release\): \S+(?: \(#\d+\))?(?:\r?\n|$)/;
/** @param {Recovery} recovery */
const supersessionMarker = ({ version, source }) =>
  `<!-- pi-npm-supersedes: ${version} ${source} -->`;
/** @param {string} manifestVersion @param {string[]} publishedVersions @param {string[]} tags */
function nextVersion(manifestVersion, publishedVersions, tags) {
  const versions = [
    manifestVersion,
    ...publishedVersions,
    ...tags.map((tag) => tag.replace(/^v/, "")),
  ].filter((version) => stable.test(version));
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

/** @param {unknown} details @param {string} sha */
function signedByBot(details, sha) {
  return (
    isRecord(details) &&
    details.sha === sha &&
    isRecord(details.author) &&
    details.author.type === "Bot" &&
    isRecord(details.commit) &&
    isRecord(details.commit.verification) &&
    details.commit.verification.verified === true
  );
}
/** @param {Commit} commit @param {string|undefined} parent @param {InspectCommit} inspectCommit @param {string} [source] */
export async function isVersionCommit(commit, parent, inspectCommit, source) {
  const marked = markedSource(commit.message);
  if (marked === undefined || !releaseSubject.test(commit.message)) {
    return null;
  }
  if (present(source) && present(parent) && !versionOnly(source, parent, commit.sha)) {
    return null;
  }
  const details = await inspectCommit(commit.sha);
  if (signedByBot(details, commit.sha)) {
    return { ...commit, source: marked };
  }
  return null;
}

/** @param {Commit[]} commits @param {InspectCommit} inspectCommit @param {string} [source] */
export async function versionCommit(commits, inspectCommit, source) {
  for (const [index, commit] of commits.entries()) {
    const found = await isVersionCommit(commit, commits[index + 1]?.sha, inspectCommit, source);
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
    const development = join(root, "development");
    buildPackage(
      source,
      development,
      await prepareHost(join(root, "host"), "official", "latest", env),
      env,
    );
    const candidate = join(root, packPackage(development, root, env).filename);
    const difference = packageDifference(candidate, tarball, join(root, "packed"), env);
    if (difference !== null) {
      console.log(
        `Main changes the published ${string(published.name)}@${string(published.version)}: ${difference}`,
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
  return path.startsWith("https://")
    ? path
    : `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY ?? ""}/${path}`;
}
/** @param {Response} response */
function nextPage(response) {
  return /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
}
/** @param {string} path @param {RequestOptions} [options] */
export async function request(
  path,
  { method = "GET", body, token = process.env.RELEASE_GH_TOKEN, paginate = false } = {},
) {
  assert.ok(present(token), "GitHub token is missing");
  /** @type {string|undefined} */
  let url = githubUrl(path);
  /** @type {unknown[]} */
  const pages = [];
  /** @type {Record<string,string>} */
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
  /** @type {NonNullable<Parameters<typeof fetch>[1]>} */
  const options = { method, headers };
  if (body) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  do {
    const response = await releaseFetch("GitHub", url, options);
    assert.ok(
      response.ok,
      `GitHub ${method} ${new URL(url).origin}${new URL(url).pathname}: HTTP ${response.status}`,
    );
    const text = await response.text();
    if (text !== "") {
      pages.push(JSON.parse(text));
    }
    url = paginate ? nextPage(response) : undefined;
  } while (url !== undefined);
  return paginate ? pages.flat() : pages[0];
}

/** @param {string} sha */
async function fastForwardMain(sha, token = process.env.RELEASE_GH_TOKEN) {
  assert.ok(present(token), "GitHub token is missing");
  const url = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY ?? ""}/git/refs/heads/main`;
  const response = await releaseFetch("GitHub", url, {
    method: "PATCH",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ sha, force: false }),
  });
  if (response.status === 422) {
    return false;
  }
  assert.ok(
    response.ok,
    `GitHub PATCH ${new URL(url).origin}${new URL(url).pathname}: HTTP ${response.status}`,
  );
  return true;
}

/** @param {Channel} entry @param {string} repository */
async function npmMetadata(entry, repository) {
  const response = await releaseFetch("npm", `${registry}${encodeURIComponent(entry.npmPackage)}`);
  assert.ok(response.ok, `Owned npm package metadata: HTTP ${response.status}`);
  const data = registryData(await response.json(), entry.npmPackage);
  assert.ok(
    data.latest !== undefined && isRecord(data.versions[data.latest]),
    "npm latest metadata is missing",
  );
  identity(entry, repository, readRecord(data.versions[data.latest]));
  return { latest: data.latest, versions: data.versions };
}

/** @param {Record<string,string>} values */
function output(values) {
  if (!present(process.env.GITHUB_OUTPUT)) {
    return;
  }
  for (const [key, value] of Object.entries(values)) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}

/** @param {string} sha @param {string} main @param {boolean} draft */
async function rerunRelease(sha, main, draft, publishedDraft = false) {
  const event = process.env.GITHUB_EVENT_NAME;
  const workflowRunFinalize = event === "workflow_run" && publishedDraft;
  if (!["schedule", "workflow_dispatch"].includes(event ?? "") && !workflowRunFinalize) {
    return;
  }
  const token = process.env.GH_TOKEN;
  const runs = await request(`actions/workflows/npm-release.yml/runs?head_sha=${sha}&per_page=10`, {
    token,
  });
  const releaseRun = records(readRecord(runs).workflow_runs).find((item) => item.head_sha === sha);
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
  } else if (releaseRun.status === "completed") {
    await retryCandidate(releaseRun, sha, workflowRunFinalize, token);
  } else {
    console.log(`npm release run ${String(releaseRun.id)} is ${string(releaseRun.status)}`);
  }
}
/** @param {Record<string,unknown>} releaseRun @param {string} sha @param {boolean} workflowRunFinalize @param {string|undefined} token */
async function retryCandidate(releaseRun, sha, workflowRunFinalize, token) {
  if (
    workflowRunFinalize &&
    (releaseRun.conclusion !== "failure" || Number(releaseRun.run_attempt ?? 1) >= 3)
  ) {
    return;
  }
  const pages = await request(`actions/runs/${String(releaseRun.id)}/artifacts?per_page=100`, {
    token,
    paginate: true,
  });
  const candidate = records(pages)
    .flatMap((page) => records(page.artifacts))
    .some((artifact) => artifact.name === `npm-candidate-${sha}` && artifact.expired !== true);
  if (workflowRunFinalize && !candidate) {
    return;
  }
  const retry = releaseRun.conclusion === "failure" && candidate ? "rerun-failed-jobs" : "rerun";
  await request(`actions/runs/${String(releaseRun.id)}/${retry}`, { method: "POST", token });
  console.log(`Requested ${retry} for npm release run ${String(releaseRun.id)}`);
}

/** @param {string} source @param {Channel} entry @param {boolean} enabled */
function versionReviewer(source, entry, enabled) {
  if (entry.versionQualification !== true) {
    return null;
  }
  assert.ok(enabled, "This package requires its exact-diff pre-commit and pre-push review");
  assert.ok(
    present(process.env.ZAI_API_KEY) &&
      present(process.env.PI_RELEASE_REVIEW_SKILL) &&
      present(process.env.RUNNER_TEMP),
    "Version review needs Z.ai, the reviewed skill, and a runner evidence directory",
  );
  const directory = join(process.env.RUNNER_TEMP, "npm-version-review");
  const home = join(process.env.RUNNER_TEMP, "npm-version-review-work", "home");
  const temp = join(process.env.RUNNER_TEMP, "npm-version-review-work", "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(temp, { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: temp,
    ZAI_API_KEY: process.env.ZAI_API_KEY,
    PI_RELEASE_REVIEW_SKILL: process.env.PI_RELEASE_REVIEW_SKILL,
    PI_RELEASE_REVIEW_AUTOMATION_VERSIONER: fileURLToPath(import.meta.url),
  };
  let installed = false;
  /** @param {string} phase @param {string} [base] */
  function review(phase, base) {
    if (!installed) {
      run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
        cwd: source,
        env: {
          PATH: env.PATH,
          HOME: home,
          TMPDIR: temp,
          npm_config_cache: process.env.npm_config_cache,
        },
        timeout: 0,
      });
      installed = true;
    }
    run(
      process.execPath,
      [
        join(source, "scripts/release-review.mjs"),
        phase,
        ...(present(base) ? ["--base", base] : []),
        "--receipt",
        join(directory, `${phase}.json`),
      ],
      { cwd: source, env, timeout: 0 },
    );
  }
  return review;
}

/** @param {string} source @param {string} main @param {string} message @param {string[]} deletedPaths @param {string} localTree */
async function publishSignedCommit(source, main, message, deletedPaths, localTree) {
  const baseCommit = readRecord(await request(`git/commits/${main}`));
  const baseTree = readRecord(baseCommit.tree);
  assert.match(string(baseTree.sha ?? ""), /^[a-f0-9]{40}$/, "Could not inspect main tree SHA");
  const tree = [];
  for (const file of versionFiles) {
    const blob = await request("git/blobs", {
      method: "POST",
      body: { content: readFileSync(join(source, file), "utf8"), encoding: "utf-8" },
    });
    assert.match(
      string(readRecord(blob).sha ?? ""),
      /^[a-f0-9]{40}$/,
      `Could not upload ${file} blob`,
    );
    tree.push({ path: file, mode: "100644", type: "blob", sha: readRecord(blob).sha });
  }
  for (const path of deletedPaths) {
    tree.push({ path, mode: "100644", type: "blob", sha: null });
  }
  const createdTree = readRecord(
    await request("git/trees", {
      method: "POST",
      body: { base_tree: baseTree.sha, tree },
    }),
  );
  assert.equal(createdTree.sha, localTree, "Remote release tree differs from reviewed local tree");
  const createdCommit = readRecord(
    await request("git/commits", {
      method: "POST",
      body: { message, tree: createdTree.sha, parents: [main] },
    }),
  );
  assert.equal(
    readRecord(createdCommit.verification ?? {}).verified,
    true,
    "GitHub did not sign the automatic version commit",
  );
  const sha = string(createdCommit.sha);
  const updated = await fastForwardMain(sha);
  return { updated, sha };
}

/** @typedef {{source:string,entry:Channel,repository:string,appSlug:string,versionReviewEnabled:boolean,recovery:Recovery|undefined}} VersionRequest */
/** @param {VersionRequest} options */
async function reconcile({ source, entry, repository, appSlug, versionReviewEnabled, recovery }) {
  const root = mkdtempSync(join(tmpdir(), "npm-version-git-"));
  /** @type {NodeJS.ProcessEnv} */
  const appEnv = {
    ...process.env,
    GH_TOKEN: process.env.RELEASE_GH_TOKEN,
    HOME: root,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  delete appEnv.ZAI_API_KEY;
  /** @param {string[]} args */
  const scopedGit = (args) => git(source, args, { env: appEnv });
  /** @param {string} sha */
  const inspectCommit = (sha) => request(`commits/${sha}`, { token: process.env.GH_TOKEN });
  try {
    const review = versionReviewer(source, entry, versionReviewEnabled);
    scopedGit(["config", "user.name", `${appSlug}[bot]`]);
    scopedGit(["config", "user.email", `${appSlug}[bot]@users.noreply.github.com`]);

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
      const commits = history(source, "refs/remotes/origin/main");
      const latestBump = await versionCommit(commits, inspectCommit, source);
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
        const manifest = identity(
          entry,
          repository,
          readRecord(JSON.parse(git(source, ["show", `${latestBump.sha}:package.json`]))),
        );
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
      if (recovery) {
        await validateRecovery(recovery);
      }
      /** @param {Commit & {source:string}} bump */
      async function previousBump(bump) {
        const bumpManifest = identity(
          entry,
          repository,
          readRecord(JSON.parse(git(source, ["show", `${bump.sha}:package.json`]))),
        );
        const releasedVersion = bumpManifest.version;
        const release = releases.find((item) => item.tag_name === `v${releasedVersion}`);
        const published = data.versions[releasedVersion];
        const { released, matches } = releaseMarker(release?.body, published);
        if (
          release &&
          !release.draft &&
          matches &&
          released !== undefined &&
          releaseVerified(released, bump, release.body, releasedVersion)
        ) {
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
          isAncestor(source, bump.sha, released) &&
          isAncestor(source, released, main) &&
          git(source, ["rev-parse", `refs/tags/v${version}^{commit}`]) === released
        );
      }
      function latestRelease() {
        const releasedVersion = data.latest;
        const tag = `v${releasedVersion}`;
        assert.ok(
          releases.some(
            (release) => release.tag_name === tag && !release.draft && !release.prerelease,
          ),
          `Latest npm version ${releasedVersion} has no published GitHub release`,
        );
        const released = git(source, ["rev-parse", `refs/tags/${tag}^{commit}`]);
        const tagged = identity(
          entry,
          repository,
          readRecord(JSON.parse(git(source, ["show", `${released}:package.json`]))),
        );
        assert.ok(
          tagged.version === releasedVersion,
          "Latest npm version and GitHub tag manifest differ",
        );
        return { released, releasedVersion };
      }
      const baseline = latestBump && !recovery ? await previousBump(latestBump) : latestRelease();
      if (!baseline) {
        return;
      }
      const { released, releasedVersion } = baseline;
      if (!recovery && versionOnly(source, released, main)) {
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
          if (!(await isVersionCommit(commit, commits[index + 1]?.sha, inspectCommit, source))) {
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
      const packageRoot = mkdtempSync(join(tmpdir(), "npm-version-package-"));
      try {
        const comparison = await comparePublishedPackage(
          source,
          main,
          readRecord(data.versions[releasedVersion]),
          packageRoot,
        );
        if (comparison.unchanged) {
          console.log(
            `Main builds the package published as v${releasedVersion}; nothing to release`,
          );
          return;
        }
        return await commitVersion(selected, releasedVersion, comparison.modules);
      } finally {
        rmSync(packageRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 1000 });
      }

      /** @param {string} selectedSource @param {string} previousVersion @param {string | undefined} modules */
      async function commitVersion(selectedSource, previousVersion, modules) {
        scopedGit(["switch", "--force", "--detach", main]);
        const manifest = identity(entry, repository, readObject(join(source, "package.json")));
        const tags = scopedGit(["tag", "--list"]).split("\n").filter(Boolean);
        const version = nextVersion(manifest.version, Object.keys(data.versions), tags);
        const notes = await releaseNotes(version);
        /** @param {string} next */
        async function releaseNotes(next) {
          const previous = releases.find(
            (item) => !item.draft && item.tag_name === `v${data.latest}`,
          )?.tag_name;
          const generated = await request("releases/generate-notes", {
            method: "POST",
            body: {
              tag_name: `v${next}`,
              target_commitish: main,
              ...(present(previous) ? { previous_tag_name: previous } : {}),
            },
          });
          const subject = git(source, ["show", "-s", "--format=%s", selectedSource]);
          const replacement = recovery
            ? `- Supersedes unpublished ${recovery.version} from ${recovery.source}. Includes all changes since v${previousVersion}; the original release records remain unchanged.\n\n`
            : "";
          return `${replacement}- ${subject} ([${selectedSource.slice(0, 7)}](https://github.com/${repository}/commit/${selectedSource}))\n\n${string(readRecord(generated).body ?? "")}`;
        }
        const fragments = treeFragments(source, "HEAD");
        stageVersion(source, {
          version,
          notes,
          date: new Date().toISOString().slice(0, 10),
          supersededVersion: recovery?.version,
          fragmentNotes: fragments.notes,
        });
        if (fragments.paths.length > 0) {
          scopedGit(["rm", "-q", "--", ...fragments.paths]);
        }
        formatVersion(source, modules);
        scopedGit(["add", ...versionFiles]);
        review?.("pre-commit");
        const message = `chore(release): ${version}\n\n${sourceMarker(selectedSource)}${recovery ? `\n\n${supersessionMarker(recovery)}` : ""}`;
        scopedGit(["commit", "-m", message]);
        assert.ok(
          versionOnly(source, main, "HEAD"),
          "Automatic version commit changed non-version files",
        );
        review?.("pre-push", main);
        const localTree = scopedGit(["rev-parse", "HEAD^{tree}"]);
        const published = await publishSignedCommit(
          source,
          main,
          message,
          fragments.paths,
          localTree,
        );
        if (published.updated) {
          git(source, ["fetch", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
          output({ commit: published.sha, version, source: selectedSource });
          console.log(
            `Committed ${entry.npmPackage}@${version} (${published.sha}) on main for ${selectedSource}`,
          );
          return;
        }
        return main;
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {string|undefined} body @param {unknown} published */
function releaseMarker(body, published) {
  const match = /<!-- pi-npm-release: ([a-f0-9]{40}) (sha512-[^\s]+) -->/.exec(body ?? "");
  return {
    released: match?.[1],
    matches: Boolean(published) && match !== null && match[2] === publishedIntegrity(published),
  };
}
/** @param {string} source */
async function checkFailedRun(source) {
  const runs = readRecord(
    await request(`actions/workflows/npm-release.yml/runs?head_sha=${source}&per_page=1`, {
      token: process.env.GH_TOKEN,
    }),
  );
  const original = records(runs.workflow_runs)[0];
  const message = "Supersession requires a failed or skipped-publish original main release run";
  assert.ok(
    original?.head_sha === source &&
      original.head_branch === "main" &&
      ["push", "schedule", "workflow_dispatch"].includes(string(original.event)) &&
      original.status === "completed",
    message,
  );
  if (original.conclusion === "failure") {
    return;
  }
  assert.ok(original.conclusion === "success" && Boolean(original.id), message);
  const response = await request(`actions/runs/${String(original.id)}/jobs?per_page=100`, {
    token: process.env.GH_TOKEN,
    paginate: true,
  });
  const jobs = records(response).flatMap((page) => records(page.jobs ?? []));
  assert.ok(
    jobs.some(
      (job) => job.name === "publish" && job.status === "completed" && job.conclusion === "skipped",
    ) &&
      !jobs.some(
        (job) =>
          (job.name === "publish" || string(job.name).endsWith(" / publish")) &&
          job.conclusion === "success",
      ),
    message,
  );
}

async function versionCli() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      source: { type: "string" },
      "app-slug": { type: "string" },
      "package-qualified": { type: "boolean", default: false },
      "version-reviewed": { type: "boolean", default: false },
      "supersede-version": { type: "string" },
      "supersede-source": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(`Usage:
  npm-version.mjs reconcile --source PATH --app-slug APP [--package-qualified] [--version-reviewed]
    [--supersede-version X.Y.Z --supersede-source FAILED_VERSION_COMMIT_SHA]

Version automation runs only in GitHub Actions on main. It compares main against the
published npm tarball and commits a GitHub-signed version, lockfile, and changelog update
directly onto main when installable package contents changed. Supersession requires an
operator workflow_dispatch of the trusted npm-version.yml caller to advance past a failed,
npm-unpublished automatic version while preserving existing release records.`);
    return;
  }
  assert.equal(
    process.env.GITHUB_ACTIONS,
    "true",
    "Version automation only runs in GitHub Actions",
  );
  assert.equal(process.env.GITHUB_REF, "refs/heads/main", "Version automation only runs from main");
  const repository = process.env.GITHUB_REPOSITORY ?? "";
  let recovery;
  if (values["supersede-version"] !== undefined || values["supersede-source"] !== undefined) {
    assert.ok(
      present(values["supersede-version"]) && present(values["supersede-source"]),
      "Supersession requires both --supersede-version and --supersede-source",
    );
    versionParts(values["supersede-version"]);
    assert.match(
      values["supersede-source"],
      /^[a-f0-9]{40}$/,
      "Supersession requires an exact failed version commit SHA",
    );
    assert.equal(positionals[0], "reconcile", "Supersession inputs apply only to reconcile");
    assert.equal(
      process.env.GITHUB_EVENT_NAME,
      "workflow_dispatch",
      "Supersession requires an operator workflow_dispatch",
    );
    assert.equal(
      process.env.GITHUB_WORKFLOW_REF,
      `${repository}/.github/workflows/npm-version.yml@refs/heads/main`,
      "Supersession requires the trusted npm-version.yml caller on main",
    );
    recovery = { version: values["supersede-version"], source: values["supersede-source"] };
  }
  const entry = fleet.find((item) => `fitchmultz/${item.repo}` === repository);
  assert.ok(entry?.npmRelease === "automatic", "Repository has no automatic npm release channel");
  assert.ok(
    entry.versionQualification !== true || values["version-reviewed"],
    `${repository} requires its exact-diff pre-commit and pre-push review before automatic versioning`,
  );
  assert.ok(
    entry.releaseQualification !== true || values["package-qualified"],
    `${repository} requires its package-specific release qualification before automatic versioning`,
  );
  assert.equal(positionals[0], "reconcile", "Choose reconcile");
  assert.ok(
    present(values.source) && present(values["app-slug"]),
    "reconcile requires --source and --app-slug",
  );
  await reconcile({
    source: resolve(values.source),
    entry,
    repository,
    appSlug: values["app-slug"],
    versionReviewEnabled: values["version-reviewed"],
    recovery,
  });
}

if (present(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await versionCli();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
