import { readObject } from "../../scripts/json-io.mjs";
import { isRecord, readArray, readRecord, records, string } from "../../scripts/validation.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = () => readObject(string(process.env["FAKE_GITHUB_STATE"]));
/** @param {unknown} data */
const save = (data) =>
  writeFileSync(string(process.env["FAKE_GITHUB_STATE"]), JSON.stringify(data));
const remote = () => string(process.env["FAKE_GITHUB_REMOTE"]);
const objectSha = /^[a-f0-9]{40}$/;
/** @param {string[]} args @param {{env?:NodeJS.ProcessEnv,input?:string|Buffer}} [options] */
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
    const index = records(entries)
      .map((entry) => {
        const object =
          entry["sha"] === null
            ? `0 ${"0".repeat(40)}`
            : `${string(entry["mode"])} ${string(entry["sha"])}`;
        return `${object}\t${string(entry["path"])}\0`;
      })
      .join("");
    git(["update-index", "-z", "--index-info"], { env, input: index });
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
  const method = options.method ?? "GET";
  const official = isRecord(data["officialHost"]) ? data["officialHost"][url.href] : undefined;
  if (typeof official === "string") {
    assert.equal(method, "GET");
    return new Response(official);
  }
  if (url.hostname === "registry.npmjs.org") {
    assert.equal(method, "GET");
    assert.equal(new Headers(options.headers).has("Authorization"), false);
    assert.ok(options.signal instanceof AbortSignal, "npm requests require an attempt timeout");
    if (url.pathname.endsWith(".tgz") && typeof data["tarballPath"] === "string") {
      return new Response(readFileSync(data["tarballPath"]));
    }
    return typeof data["invalidNpmJson"] === "string"
      ? new Response(data["invalidNpmJson"])
      : json(data["registry"]);
  }
  if (url.hostname !== "api.github.com") {
    throw new Error(`Unexpected host: ${url.href}`);
  }
  if (method !== "GET") {
    appendFileSync(string(process.env["FAKE_GITHUB_LOG"]), `${method} ${url.pathname}\n`);
  }
  const prefix = `/repos/${string(process.env["GITHUB_REPOSITORY"])}/`;
  if (!url.pathname.startsWith(prefix)) {
    throw new Error(`Unexpected GitHub path: ${url.href}`);
  }
  const path = url.pathname.slice(prefix.length);

  verifyRequest(path, method, new Headers(options.headers).get("Authorization"));
  return route(path, url, options, data);
};

/** @param {string} path @param {string} method @param {string|null} authorization */
function verifyRequest(path, method, authorization) {
  if (path === "releases") {
    assert.equal(authorization, "Bearer app-fixture");
    assert.equal(method, "GET");
  } else if (path.startsWith("actions/") || path.startsWith("commits/")) {
    assert.equal(authorization, "Bearer read-fixture");
    assert.equal(method, /\/(?:rerun(?:-failed-jobs)?|dispatches)$/.test(path) ? "POST" : "GET");
  } else {
    assert.equal(authorization, "Bearer app-fixture");
    if (path === "git/refs/heads/main") {
      assert.equal(method, "PATCH");
    } else {
      assert.equal(method, /^git\/commits\/[a-f0-9]{40}$/.test(path) ? "GET" : "POST");
    }
  }
}

/** @param {string} path @param {URL} url @param {NonNullable<Parameters<typeof fetch>[1]>} options @param {Record<string,unknown>} data */
function route(path, url, options, data) {
  if (/^commits\/[a-f0-9]{40}$/.test(path)) {
    const sha = path.split("/")[1];
    const isBot = readArray(data["botCommits"] ?? []).includes(sha);
    const verified = isBot && !readArray(data["unverifiedCommits"] ?? []).includes(sha);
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
  return releaseRoute(path, url, options, data);
}
/** @param {Record<string,unknown>} data @param {NonNullable<Parameters<typeof fetch>[1]>} options */
function updateMainRef(data, options) {
  assert.ok(options.signal instanceof AbortSignal, "GitHub ref writes require an attempt timeout");
  if (isRecord(data["refUpdateError"])) {
    const status =
      typeof data["refUpdateError"]["status"] === "number" ? data["refUpdateError"]["status"] : 422;
    if (typeof data["refUpdateError"]["text"] === "string") {
      return new Response(data["refUpdateError"]["text"], { status });
    }
    return json(
      data["refUpdateError"]["body"] ?? { message: data["refUpdateError"]["message"] },
      status,
    );
  }
  const body = readRecord(JSON.parse(string(options.body)));
  const [note, ...remaining] = readArray(data["concurrentAdvances"] ?? []);
  if (note !== undefined) {
    data["concurrentAdvances"] = remaining;
    save(data);
    advanceConcurrently(string(note));
  }
  const sha = string(body["sha"]);
  assert.match(sha, objectSha);
  const currentMain = git(["rev-parse", "--verify", "refs/heads/main"]);
  const ancestor = spawnSync(
    "git",
    ["--git-dir", remote(), "merge-base", "--is-ancestor", currentMain, sha],
    { encoding: "utf8" },
  );
  if (ancestor.error) {
    throw ancestor.error;
  }
  assert.equal(ancestor.signal, null, ancestor.stderr);
  assert.ok(ancestor.status === 0 || ancestor.status === 1, ancestor.stderr);
  if (body["force"] !== true && ancestor.status === 1) {
    return json({ message: "Update is not a fast forward" }, 422);
  }
  git(["update-ref", "refs/heads/main", sha, currentMain]);
  return json({ ref: "refs/heads/main", object: { sha } });
}

/** @param {string} path @param {NonNullable<Parameters<typeof fetch>[1]>} options */
function gitWrite(path, options) {
  const data = state();
  if (path === "git/blobs" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    assert.equal(body["encoding"], "base64");
    const sha = git(["hash-object", "-w", "--stdin"], {
      input: Buffer.from(string(body["content"]), "base64"),
    });
    return json({ sha }, 201);
  }
  if (path === "git/trees" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    const sha = buildTree(string(body["base_tree"]), body["tree"]);
    return json({ sha: data["createdTreeSha"] ?? sha }, 201);
  }
  if (path === "git/commits" && options.method === "POST") {
    const body = readRecord(JSON.parse(string(options.body)));
    const sha = git(
      [
        "commit-tree",
        string(body["tree"]),
        ...readArray(body["parents"]).flatMap((parent) => ["-p", string(parent)]),
        "-m",
        string(body["message"]),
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
    data["botCommits"] = [...readArray(data["botCommits"] ?? []), sha];
    save(data);
    const verified = data["createdCommitVerified"] !== false;
    return json(
      {
        sha: data["createdCommitSha"] ?? sha,
        verification: { verified, reason: verified ? "valid" : "unsigned" },
      },
      201,
    );
  }
  if (path === "git/refs/heads/main" && options.method === "PATCH") {
    return updateMainRef(data, options);
  }
  throw new Error(`Unexpected Git write: ${path}`);
}
/** @param {URL} url @param {Record<string,unknown>} data @param {unknown[]} items @param {string} [key] */
function page(url, data, items, key) {
  const requested = Number(url.searchParams.get("per_page") ?? 30);
  const size = Math.min(typeof data["pageSize"] === "number" ? data["pageSize"] : 100, requested);
  const number = Number(url.searchParams.get("page") ?? 1);
  assert.ok(Number.isSafeInteger(size) && size > 0);
  assert.ok(Number.isSafeInteger(number) && number > 0);
  const batch = items.slice((number - 1) * size, number * size);
  const response = json(key === undefined ? batch : { [key]: batch });
  if (number * size < items.length) {
    const next = new URL(url);
    next.searchParams.set("page", String(number + 1));
    response.headers.set("Link", `<${next.href}>; rel="next"`);
  }
  return response;
}

/** @param {string} path @param {URL} url @param {NonNullable<Parameters<typeof fetch>[1]>} options @param {Record<string,unknown>} data */
function releaseRoute(path, url, options, data) {
  if (path === "releases/generate-notes") {
    const {
      tag_name: tag,
      target_commitish: target,
      previous_tag_name: previous,
    } = readRecord(JSON.parse(string(options.body)));
    appendFileSync(
      string(process.env["FAKE_GITHUB_LOG"]),
      `generate-notes previous=${previous === undefined ? "" : string(previous)}\n`,
    );
    if (typeof data["generatedNotes"] === "string") {
      return json({ body: data["generatedNotes"] });
    }
    const changes = git([
      "log",
      "--first-parent",
      "--reverse",
      "--format=* %s",
      previous === undefined ? string(target) : `${string(previous)}..${string(target)}`,
    ]);
    return json({
      body: `## What's Changed\n\n${changes}\n\n**Full Changelog**: https://github.com/${string(process.env["GITHUB_REPOSITORY"])}/${previous === undefined ? `releases/tag/${string(tag)}` : `compare/${string(previous)}...${string(tag)}`}`,
    });
  }
  if (path === "releases") {
    return page(url, data, records(data["releases"]));
  }
  if (path === "actions/workflows/npm-release.yml/runs") {
    const filters = { head_sha: "head_sha", branch: "head_branch", event: "event" };
    const runs = records(data["runs"]).filter((run) =>
      Object.entries(filters).every(
        ([parameter, field]) =>
          !url.searchParams.has(parameter) || url.searchParams.get(parameter) === run[field],
      ),
    );
    return page(url, data, runs, "workflow_runs");
  }
  if (path === "actions/workflows/npm-release.yml/dispatches" && options.method === "POST") {
    return new Response(null, { status: 204 });
  }
  const match = /^actions\/runs\/(\d+)\/(artifacts|jobs)$/.exec(path);
  if (match?.[2] === "artifacts") {
    const artifacts = records(data["artifacts"] ?? []).filter(
      (item) => item["run_id"] === Number(match[1]),
    );
    return page(url, data, artifacts, "artifacts");
  }
  if (match?.[2] === "jobs") {
    assert.equal(
      url.searchParams.get("filter"),
      "all",
      "Supersession needs jobs from previous attempts",
    );
    const entry = isRecord(data["jobsByRun"]) ? data["jobsByRun"][string(match[1])] : undefined;
    if (entry === null) {
      return json({});
    }
    return page(url, data, records(entry ?? []), "jobs");
  }
  if (/^actions\/runs\/\d+\/rerun(?:-failed-jobs)?$/.test(path)) {
    return new Response(null, { status: 201 });
  }
  throw new Error(`Unexpected GitHub request: ${options.method ?? "GET"} ${path}`);
}
