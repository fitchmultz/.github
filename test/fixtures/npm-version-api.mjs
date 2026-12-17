import { readObject, readRecord, readArray, records, string } from "../../scripts/common.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = () => readObject(string(process.env.FAKE_GITHUB_STATE));
/** @param {unknown} data */
const save = (data) => writeFileSync(string(process.env.FAKE_GITHUB_STATE), JSON.stringify(data));
const remote = () => string(process.env.FAKE_GITHUB_REMOTE);
/** @param {string[]} args @param {{env?:NodeJS.ProcessEnv,input?:string}} [options] */
const git = (args, options = {}) =>
  execFileSync("git", ["--git-dir", remote(), ...args], { encoding: "utf8", ...options }).trim();
/** @param {unknown} value */
const json = (value, status = 200) => Response.json(value, { status });

/** @param {string} baseTree @param {unknown} entries */
function buildTree(baseTree, entries) {
  const dir = mkdtempSync(join(tmpdir(), "fake-gh-tree-"));
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
  try {
    git(["read-tree", baseTree], { env });
    for (const entry of records(entries)) {
      if (entry.sha === null) {
        git(["update-index", "--index-info"], {
          env,
          input: `0 0000000000000000000000000000000000000000\t${string(entry.path)}\n`,
        });
      } else {
        git(
          [
            "update-index",
            "--add",
            "--cacheinfo",
            `${string(entry.mode)},${string(entry.sha)},${string(entry.path)}`,
          ],
          { env },
        );
      }
    }
    return git(["write-tree"], { env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** @param {string} note */
function advanceConcurrently(note) {
  const mainSha = git(["rev-parse", "refs/heads/main"]);
  const baseTree = git(["rev-parse", `${mainSha}^{tree}`]);
  const blobSha = git(["hash-object", "-w", "--stdin"], { input: `${note}\n` });
  const nextTree = buildTree(baseTree, [
    { path: "concurrent.txt", mode: "100644", type: "blob", sha: blobSha },
  ]);
  const commitSha = git(["commit-tree", nextTree, "-p", mainSha, "-m", note], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Concurrent merge",
      GIT_AUTHOR_EMAIL: "dev@example.invalid",
      GIT_COMMITTER_NAME: "Concurrent merge",
      GIT_COMMITTER_EMAIL: "dev@example.invalid",
    },
  });
  git(["update-ref", "refs/heads/main", commitSha]);
}

globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const data = state();
  const prefix = `/repos/${string(process.env.GITHUB_REPOSITORY)}/`;
  if (url.hostname === "registry.npmjs.org") {
    if (url.pathname.endsWith(".tgz") && typeof data.tarballPath === "string") {
      return new Response(readFileSync(data.tarballPath));
    }
    if (
      url.pathname === "/@earendil-works%2Fpi-coding-agent/latest" &&
      data.officialHost !== undefined
    ) {
      return Response.json(data.officialHost);
    }
    return json(data.registry);
  }
  if (url.hostname !== "api.github.com") {
    throw new Error(`Unexpected host: ${url.href}`);
  }
  if (options.method !== undefined && options.method !== "GET") {
    appendFileSync(string(process.env.FAKE_GITHUB_LOG), `${options.method} ${url.pathname}\n`);
  }
  if (!url.pathname.startsWith(prefix)) {
    throw new Error(`Unexpected GitHub path: ${url.href}`);
  }
  const path = url.pathname.slice(prefix.length);

  return route(path, options, data);
};
/** @param {string} path @param {NonNullable<Parameters<typeof fetch>[1]>} options @param {Record<string,unknown>} data */
function route(path, options, data) {
  if (/^commits\/[a-f0-9]{40}$/.test(path)) {
    const sha = path.split("/")[1];
    const isBot = readArray(data.botCommits ?? []).includes(sha);
    const verified = isBot && !readArray(data.unverifiedCommits ?? []).includes(sha);
    return json({
      sha,
      author: isBot
        ? { login: "pi-durable[bot]", type: "Bot" }
        : { login: "fitchmultz", type: "User" },
      commit: { verification: { verified, reason: verified ? "valid" : "unsigned" } },
    });
  }
  if (/^git\/commits\/[a-f0-9]{40}$/.test(path) && (options.method ?? "GET") === "GET") {
    const sha = path.split("/")[2];
    return json({ sha, tree: { sha: git(["rev-parse", `${string(sha)}^{tree}`]) } });
  }
  if (path.startsWith("git/")) {
    return gitWrite(path, options);
  }
  return releaseRoute(path, options, data);
}
/** @param {string} path @param {NonNullable<Parameters<typeof fetch>[1]>} options */
function gitWrite(path, options) {
  const data = state();
  if (path === "git/blobs" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    const sha = git(["hash-object", "-w", "--stdin"], { input: string(body.content) });
    return json({ sha }, 201);
  }
  if (path === "git/trees" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    const sha = buildTree(string(body.base_tree), body.tree);
    return json({ sha }, 201);
  }
  if (path === "git/commits" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    const sha = git(
      [
        "commit-tree",
        string(body.tree),
        ...readArray(body.parents).flatMap((parent) => ["-p", string(parent)]),
        "-m",
        string(body.message),
      ],
      {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "pi-durable[bot]",
          GIT_AUTHOR_EMAIL: "pi-durable[bot]@users.noreply.github.com",
          GIT_COMMITTER_NAME: "GitHub",
          GIT_COMMITTER_EMAIL: "noreply@github.com",
        },
      },
    );
    data.botCommits = [...readArray(data.botCommits ?? []), sha];
    save(data);
    return json({ sha, verification: { verified: true, reason: "valid" } }, 201);
  }
  if (path === "git/refs/heads/main" && options.method === "PATCH") {
    const body = readRecord(JSON.parse(string(options.body)));
    const [note, ...remaining] = readArray(data.concurrentAdvances ?? []);
    if (note !== undefined) {
      data.concurrentAdvances = remaining;
      save(data);
      advanceConcurrently(string(note));
    }
    const currentMain = git(["rev-parse", "refs/heads/main"]);
    const ancestor = spawnSync("git", [
      "--git-dir",
      remote(),
      "merge-base",
      "--is-ancestor",
      currentMain,
      string(body.sha),
    ]);
    if (body.force !== true && ancestor.status !== 0) {
      return json({ message: "Update is not a fast forward" }, 422);
    }
    git(["update-ref", "refs/heads/main", string(body.sha)]);
    return json({ ref: "refs/heads/main", object: { sha: body.sha } });
  }
  throw new Error(`Unexpected Git write: ${path}`);
}
/** @param {string} path @param {NonNullable<Parameters<typeof fetch>[1]>} options @param {Record<string,unknown>} data */
function releaseRoute(path, options, data) {
  if (path === "releases/generate-notes") {
    const {
      tag_name: tag,
      target_commitish: target,
      previous_tag_name: previous,
    } = readRecord(JSON.parse(string(options.body)));
    appendFileSync(
      string(process.env.FAKE_GITHUB_LOG),
      `generate-notes previous=${string(previous)}\n`,
    );
    const changes = git([
      "log",
      "--first-parent",
      "--reverse",
      "--format=* %s",
      `${string(previous)}..${string(target)}`,
    ]);
    return json({
      body: `## What's Changed\n\n${changes}\n\n**Full Changelog**: https://github.com/${string(process.env.GITHUB_REPOSITORY)}/compare/${string(previous)}...${string(tag)}`,
    });
  }
  if (path === "releases") {
    // GitHub lists draft releases only to tokens with push access.
    const push = new Headers(options.headers).get("Authorization") === "Bearer app-fixture";
    return json(
      push ? data.releases : records(data.releases).filter((release) => release.draft !== true),
    );
  }
  if (path === "actions/workflows/npm-release.yml/runs") {
    return json({ workflow_runs: data.runs });
  }
  if (path === "actions/workflows/npm-release.yml/dispatches" && options.method === "POST") {
    return new Response(null, { status: 204 });
  }
  if (/^actions\/runs\/\d+\/artifacts$/.test(path)) {
    return json({ artifacts: data.artifacts ?? [] });
  }
  if (/^actions\/runs\/\d+\/jobs$/.test(path)) {
    return json({ jobs: data.runJobs ?? [] });
  }
  if (/^actions\/runs\/\d+\/rerun(?:-failed-jobs)?$/.test(path)) {
    return new Response(null, { status: 201 });
  }
  throw new Error(`Unexpected GitHub request: ${options.method ?? "GET"} ${path}`);
}
