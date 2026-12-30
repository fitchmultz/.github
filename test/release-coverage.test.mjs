import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { releaseCoverage } from "../scripts/release-coverage.mjs";
import { git, write } from "./fixtures/npm-version-harness.mjs";

const covered = { covered: true, reason: "PR run 2 qualified the same tree, hosts and tooling" };
const invalidInputs = "Invalid release coverage inputs";
const notVersion = "Not a verified version-only commit for this release source";
const noPr = "No merged main PR for the bump parent";
const noRun = "No matching successful PR run";
const truncated = "Workflow run search truncated before a matching qualification receipt was found";
const missingArtifact = "Could not retrieve a qualification receipt from a matching PR run";
const mismatch = "Qualification receipt mismatch: ";

/** @param {string} reason */
const uncovered = (reason) => ({ covered: false, reason });
const unused = () => assert.fail("Unexpected evidence lookup");
const fullPage = Array.from({ length: 100 }, () => ({}));

/** @param {import("node:test").TestContext} t @param {{change?:(source:string)=>void,previous?:string,current?:string,largeLock?:boolean}} [options] */
function fixture(t, { change, previous = "1.0.0", current = "1.0.1", largeLock = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-release-coverage-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "extension");
  mkdirSync(source);
  /** @param {...string} args */
  const run = (...args) => git(source, ...args);
  run("init", "--quiet", "--initial-branch=main");
  run("config", "user.name", "Release test");
  run("config", "user.email", "release-test@example.invalid");

  const lockPath = join(source, "package-lock.json");
  const packages = largeLock
    ? Object.fromEntries(
        Array.from({ length: 10_000 }, (_, index) => [
          `node_modules/test-package-${index}`,
          {
            version: "1.0.0",
            resolved: `https://registry.npmjs.org/test-package-${index}/-/test-package-${index}-1.0.0.tgz`,
          },
        ]),
      )
    : {};
  /** @param {string} version */
  function setVersion(version) {
    write(join(source, "package.json"), { name: "pi-oracle", version });
    write(lockPath, { version, packages: { "": { version }, ...packages } });
  }
  /** @param {string} message */
  function commit(message) {
    run("add", ".");
    run("commit", "--quiet", "-m", message);
    return run("rev-parse", "HEAD");
  }
  setVersion(previous);
  const releaseSource = commit("First merged PR");
  mkdirSync(join(source, "changelog.d"));
  const fragment = join(source, "changelog.d/fix.md");
  writeFileSync(fragment, "Fix something.");
  const parent = commit("Another merged PR");
  const testedTree = run("rev-parse", "HEAD^{tree}");
  setVersion(current);
  rmSync(fragment);
  writeFileSync(join(source, "CHANGELOG.md"), `## ${current}\n\nFix something.\n`);
  change?.(source);
  const bump = `chore(release): ${current}\n\n<!-- pi-npm-source: ${releaseSource} -->`;
  const sourceRef = commit(bump);
  const hosts = {
    officialVersion: "1.10.0",
    forkRef: "a".repeat(40),
    automationRef: "b".repeat(40),
  };
  /** @type {import("../scripts/release-coverage.mjs").Plan} */
  const plan = { ...hosts, source, sourceRef, releaseSource, repository: "fitchmultz/pi-oracle" };
  const prHead = "c".repeat(40);
  const receipt = {
    ...hosts,
    testedSha: "d".repeat(40),
    testedTree,
    prHead,
    prBase: releaseSource,
    extra: {},
    lanes: [
      { os: "ubuntu-latest", host: "official", node: "26" },
      { os: "ubuntu-latest", host: "fork", node: "26" },
    ],
  };
  const workflow = {
    id: 2,
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_sha: prHead,
    path: ".github/workflows/pi-compatibility.yml",
  };
  const bot = {
    sha: sourceRef,
    author: { type: "Bot" },
    commit: { verification: { verified: true } },
  };
  const pull = {
    merge_commit_sha: parent,
    merged_at: "2026-12-01T12:00:00Z",
    base: { ref: "main", repo: { full_name: plan.repository } },
    head: { sha: prHead },
  };
  const pullPath = `commits/${parent}/pulls?per_page=100`;
  const runPath = (head = prHead) =>
    `actions/workflows/${workflow.path.split("/").at(-1) ?? ""}/runs?event=pull_request&status=success&head_sha=${head}&per_page=100`;
  /** @param {string} path */
  function api(path) {
    switch (path) {
      case `commits/${sourceRef}`:
        return bot;
      case pullPath:
        return [pull];
      default:
        assert.equal(path, runPath());
        return { total_count: 1, workflow_runs: [workflow] };
    }
  }
  return {
    root,
    plan,
    parent,
    bump,
    lockPath,
    receipt,
    api,
    pullPath,
    pull,
    runPath,
    workflow,
    bot,
  };
}

await test("a verified bump reuses the actual parent's tree and fleet lanes", async (t) => {
  const { plan, parent, receipt, api } = fixture(t);
  assert.notEqual(receipt.testedSha, parent);
  assert.equal(receipt.prBase, plan.releaseSource);
  assert.deepEqual(await releaseCoverage(plan, api, () => receipt), covered);
  assert.deepEqual(
    await releaseCoverage(
      plan,
      async (path) => api(path),
      async () => receipt,
    ),
    covered,
  );
});

await test("receipt mismatches name the invalid or different fields", async (t) => {
  const { plan, receipt, api } = fixture(t);
  const otherSha = "e".repeat(40);
  /** @type {Array<[string, Record<string, unknown>]>} */
  const cases = [
    ["testedSha", { testedSha: "short" }],
    ["testedSha", { testedSha: null }],
    ["prBase", { prBase: otherSha.toUpperCase() }],
    ["prBase", { prBase: undefined }],
    ["testedTree", { testedTree: otherSha }],
    ["prHead", { prHead: otherSha }],
    ["officialVersion", { officialVersion: "1.10.1" }],
    ["forkRef", { forkRef: otherSha }],
    ["automationRef", { automationRef: otherSha }],
    ["extra", { extra: { editorRef: otherSha } }],
    ["lanes", { lanes: receipt.lanes.slice(1) }],
    ["lanes", { lanes: { first: receipt.lanes[0] } }],
    ["lanes", { lanes: [...receipt.lanes, { node: 26 }] }],
    ["lanes, prBase", { lanes: [], prBase: "" }],
  ];
  for (const [fields, patch] of cases) {
    assert.deepEqual(
      await releaseCoverage(plan, api, () => ({ ...receipt, ...patch })),
      uncovered(`${mismatch}${fields}`),
    );
  }
  assert.deepEqual(await releaseCoverage(plan, api, () => null), uncovered(`${mismatch}receipt`));
});

await test("a failed artifact lookup does not rule out another green run", async (t) => {
  const { plan, receipt, api, runPath, workflow } = fixture(t);
  /** @type {number[]} */
  const seen = [];
  /** @param {string} path */
  const withOlderRun = (path) =>
    path === runPath() ? { workflow_runs: [{ ...workflow, id: 1 }, workflow] } : api(path);
  /** @param {number} id */
  function find(id) {
    seen.push(id);
    if (id === 1) {
      throw new Error("Expired artifact");
    }
    return receipt;
  }
  assert.deepEqual(await releaseCoverage(plan, withOlderRun, find), covered);
  assert.deepEqual(seen, [1, 2]);
  assert.deepEqual(
    await releaseCoverage(plan, api, () => {
      throw new Error("Missing artifact");
    }),
    uncovered(missingArtifact),
  );
});

await test("run identity requires a completed successful pull request with a positive safe ID", async (t) => {
  const { plan, api, workflow, runPath } = fixture(t);
  const cases = [
    { event: "push" },
    { path: ".github/workflows/other.yml" },
    { head_sha: "a".repeat(40) },
    { status: "in_progress" },
    { status: undefined },
    { conclusion: "failure" },
    ...[undefined, "2", -1, 0, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity].map((id) => ({
      id,
    })),
  ];
  for (const patch of cases) {
    const result = await releaseCoverage(
      plan,
      (path) => (path === runPath() ? { workflow_runs: [{ ...workflow, ...patch }] } : api(path)),
      unused,
    );
    assert.deepEqual(result, uncovered(noRun), JSON.stringify(patch));
  }
});

await test("only a merged main PR for this repository and merge commit can supply evidence", async (t) => {
  const { plan, receipt, api, pullPath, pull } = fixture(t);
  const cases = [
    { merged_at: null },
    { merged_at: "" },
    { merged_at: true },
    { base: { ...pull.base, ref: "next" } },
    { base: { ref: "main" } },
    { base: { ...pull.base, repo: null } },
    { base: { ...pull.base, repo: plan.repository } },
    { base: { ...pull.base, repo: {} } },
    { base: { ...pull.base, repo: { full_name: null } } },
    { base: { ...pull.base, repo: { full_name: true } } },
    { base: { ...pull.base, repo: { full_name: "fitchmultz/other" } } },
    { merge_commit_sha: plan.releaseSource },
    { head: { sha: "not-a-sha" } },
  ];
  for (const patch of cases) {
    const result = await releaseCoverage(
      plan,
      (path) => (path === pullPath ? [{ ...pull, ...patch }] : api(path)),
      unused,
    );
    assert.deepEqual(result, uncovered(noPr), JSON.stringify(patch));
  }
  const repo = { full_name: plan.repository.toUpperCase() };
  const result = await releaseCoverage(
    plan,
    (path) => (path === pullPath ? [{ ...pull, base: { ...pull.base, repo } }] : api(path)),
    () => receipt,
  );
  assert.deepEqual(result, covered);
});

await test("associated PRs paginate and every distinct merged head is searched", async (t) => {
  const { plan, receipt, api, pullPath, pull, runPath } = fixture(t);
  const firstHead = "e".repeat(40);
  const firstPull = { ...pull, head: { sha: firstHead } };
  /** @type {string[]} */
  const paths = [];
  assert.deepEqual(
    await releaseCoverage(
      plan,
      (path) => {
        paths.push(path);
        if (path === pullPath) {
          return [firstPull, ...fullPage.slice(1)];
        }
        if (path === `${pullPath}&page=2`) {
          return [firstPull, pull];
        }
        if (path === runPath(firstHead)) {
          return { workflow_runs: [] };
        }
        return api(path);
      },
      () => receipt,
    ),
    covered,
  );
  assert.deepEqual(paths, [
    `commits/${plan.sourceRef}`,
    pullPath,
    `${pullPath}&page=2`,
    runPath(firstHead),
    runPath(),
  ]);
});

await test("run pages are searched to a match and incomplete inspection is reported", async (t) => {
  const { plan, receipt, api, runPath, workflow } = fixture(t);
  const runQuery = runPath();
  assert.deepEqual(
    await releaseCoverage(
      plan,
      (path) => {
        if (path === runQuery) {
          return { total_count: 101, workflow_runs: fullPage };
        }
        if (path === `${runQuery}&page=2`) {
          return { total_count: 101, workflow_runs: [workflow] };
        }
        return api(path);
      },
      () => receipt,
    ),
    covered,
  );
  const cappedQueries = [
    runQuery,
    ...Array.from({ length: 9 }, (_, i) => `${runQuery}&page=${i + 2}`),
  ];
  for (const { total_count, reason } of [
    { total_count: undefined, reason: truncated },
    { total_count: 1000, reason: noRun },
    { total_count: 1001, reason: truncated },
  ]) {
    /** @type {string[]} */
    const pages = [];
    const page = { workflow_runs: fullPage, ...(total_count === undefined ? {} : { total_count }) };
    assert.deepEqual(
      await releaseCoverage(
        plan,
        (path) => {
          if (!path.startsWith(runQuery)) {
            return api(path);
          }
          pages.push(path);
          return page;
        },
        unused,
      ),
      uncovered(reason),
      `total_count: ${String(total_count)}`,
    );
    assert.deepEqual(pages, cappedQueries);
  }
  assert.deepEqual(
    await releaseCoverage(
      plan,
      (path) => (path === runQuery ? { total_count: 9, workflow_runs: [] } : api(path)),
      unused,
    ),
    uncovered(truncated),
  );
  for (const total_count of [-1, "5", 0.5, null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(
      await releaseCoverage(
        plan,
        (path) => (path === runQuery ? { total_count, workflow_runs: [] } : api(path)),
        unused,
      ),
      uncovered("Could not inspect PR qualification evidence"),
    );
  }
});

await test("custom evidence matches exact tooling with projected caller lanes and empty inputs default", async (t) => {
  const { plan, receipt, api, workflow } = fixture(t);
  assert.deepEqual(
    await releaseCoverage(
      { ...plan, workflowPath: "", extraJson: "", receiptName: "", requiredLanes: "" },
      api,
      () => receipt,
    ),
    covered,
  );
  workflow.path = ".github/workflows/ci.yaml";
  plan.workflowPath = workflow.path;
  const lane = { os: "macos-latest", host: "fork", node: "26" };
  receipt.lanes = [lane];
  plan.requiredLanes = JSON.stringify([{ ...lane, label: "Mac fork" }]);
  receipt.extra = { editorRef: "f".repeat(40) };
  plan.extraJson = JSON.stringify(receipt.extra);
  assert.deepEqual(await releaseCoverage(plan, api, () => receipt), covered);
  lane.node = "22";
  assert.deepEqual(await releaseCoverage(plan, api, () => receipt), uncovered(`${mismatch}lanes`));
});

await test("invalid inputs are rejected before querying evidence", async (t) => {
  const { plan } = fixture(t);
  const cases = [
    { source: "" },
    { repository: "other" },
    { repository: "org/name/else" },
    { repository: "org/a?b" },
    { sourceRef: "a".repeat(39) },
    { releaseSource: "g".repeat(40) },
    { forkRef: "A".repeat(40) },
    { automationRef: `${plan.automationRef}\n` },
    { officialVersion: "1.2.3-beta.1" },
    { officialVersion: "01.2.3" },
    { officialVersion: "1.1.9007199254740992" },
    ...[
      "ci.yml",
      ".github/workflows/sub/ci.yml",
      ".github/workflows/ci.json",
      ".github/workflows/.yml",
    ].map((workflowPath) => ({ workflowPath })),
    ...["{", "[]", "null"].map((extraJson) => ({ extraJson })),
    ...[".", "..", " \t", "-bad", "one/two", "one\\two"].map((receiptName) => ({ receiptName })),
    ...["[]", "{}", '[{"os":"linux","host":"fork","node":26}]'].map((requiredLanes) => ({
      requiredLanes,
    })),
  ];
  /** @type {string[]} */
  const paths = [];
  for (const patch of cases) {
    assert.deepEqual(
      await releaseCoverage(
        { ...plan, ...patch },
        (path) => {
          paths.push(path);
        },
        unused,
      ),
      uncovered(invalidInputs),
      JSON.stringify(patch),
    );
  }
  assert.deepEqual(paths, []);
});

await test("root and merge commits are rejected before querying GitHub", async (t) => {
  const { plan, bump, parent } = fixture(t);
  const tree = git(plan.source, "rev-parse", `${plan.sourceRef}^{tree}`);
  /** @type {string[]} */
  const calls = [];
  for (const parents of [[], ["-p", parent, "-p", plan.releaseSource]]) {
    const sourceRef = git(plan.source, "commit-tree", tree, ...parents, "-m", bump);
    assert.deepEqual(
      await releaseCoverage(
        { ...plan, sourceRef },
        (path) => {
          calls.push(path);
        },
        unused,
      ),
      uncovered("Release commit does not have exactly one parent"),
    );
  }
  assert.deepEqual(calls, []);
});

await test("unverified or non-version commits cannot reuse qualification", async (t) => {
  const changed = fixture(t, {
    change: (source) =>
      write(join(source, "package.json"), {
        name: "pi-oracle",
        version: "1.0.1",
        main: "other.js",
      }),
  });
  assert.deepEqual(await releaseCoverage(changed.plan, changed.api, unused), uncovered(notVersion));
  const { plan, api, bot } = fixture(t);
  bot.commit.verification.verified = false;
  assert.deepEqual(await releaseCoverage(plan, api, unused), uncovered(notVersion));
  const downgraded = fixture(t, { previous: "1.1.0" });
  assert.deepEqual(
    await releaseCoverage(downgraded.plan, downgraded.api, unused),
    uncovered(notVersion),
  );
  const leadingZero = fixture(t, { current: "01.0.1" });
  assert.deepEqual(
    await releaseCoverage(leadingZero.plan, leadingZero.api, unused),
    uncovered(notVersion),
  );
  const prerelease = fixture(t, { previous: "1.0.1-beta.2" });
  assert.deepEqual(
    await releaseCoverage(prerelease.plan, prerelease.api, () => prerelease.receipt),
    covered,
  );
});

await test("a verified bump with a lockfile larger than one MiB reuses qualification", async (t) => {
  const { plan, api, receipt, lockPath } = fixture(t, { largeLock: true });
  assert.ok(readFileSync(lockPath).length > 1024 * 1024);
  assert.deepEqual(await releaseCoverage(plan, api, () => receipt), covered);
});

/** @param {import("node:test").TestContext} t @param {import("node:http").RequestListener} handler */
async function serve(t, handler) {
  const server = createServer(handler);
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve(undefined);
          }
        });
      }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

/** @param {string} root @param {string} json @param {{symlink?:boolean,storedBytes?:number}} [options] */
function archive(root, json, { symlink = false, storedBytes = 0 } = {}) {
  const dir = mkdtempSync(join(root, "artifact-"));
  const filename = "qualification-receipt.json";
  if (symlink) {
    symlinkSync(json, join(dir, filename));
  } else {
    writeFileSync(join(dir, filename), json);
  }
  const zip = join(dir, "receipt.zip");
  const args = ["-qy", zip, filename];
  if (storedBytes > 0) {
    writeFileSync(join(dir, "payload.bin"), Buffer.alloc(storedBytes));
    args.push("-0", "payload.bin");
  }
  execFileSync("zip", args, {
    cwd: dir,
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return readFileSync(zip);
}

await test("CLI retries GitHub and downloads the latest retained artifact without sending credentials to storage", async (t) => {
  const { root, plan, receipt, api, runPath, pullPath } = fixture(t);
  const name = "qualification & hosts";
  const token = "local-fake-token";
  const output = join(root, "output");
  const downloadDir = join(root, "tmp");
  mkdirSync(downloadDir);
  const validZip = archive(root, JSON.stringify(receipt));
  /** @type {(response:import("node:http").ServerResponse)=>void} */
  let sendZip = (response) => {
    response.end(validZip);
  };
  /** @type {Array<{auth:string|undefined,version:string|string[]|undefined,url:string|undefined}>} */
  const blobRequests = [];
  const blob = await serve(t, (request, response) => {
    blobRequests.push({
      auth: request.headers.authorization,
      version: request.headers["x-github-api-version"],
      url: request.url,
    });
    sendZip(response);
  });
  const prefix = `/repos/${plan.repository}/`;
  const listing = `actions/runs/2/artifacts?name=${encodeURIComponent(name)}&per_page=100`;
  const commit = `commits/${plan.sourceRef}`;
  const firstAttempt = { id: 90, name, created_at: "2026-12-01T10:00:00Z", expired: false };
  const tiedAttempt = { ...firstAttempt, id: 14, created_at: "2026-12-02T10:00:00Z" };
  const latestAttempt = { ...tiedAttempt, id: 23 };
  const download = `actions/artifacts/${latestAttempt.id}/zip`;
  const expired = { ...latestAttempt, id: 99, created_at: "2026-12-03T10:00:00Z", expired: true };
  const wrongName = { ...expired, name: "another-artifact", expired: false };
  const blobPath = "/archive?signature=private-redirect-token";
  const routes = {
    [commit]: api(commit),
    [pullPath]: api(pullPath),
    [runPath()]: api(runPath()),
    [listing]: { total_count: 104, artifacts: [firstAttempt, ...fullPage.slice(1)] },
    [`${listing}&page=2`]: {
      total_count: 104,
      artifacts: [wrongName, expired, tiedAttempt, latestAttempt],
    },
  };
  const retries = [429, 503];
  /** @type {{total_count:number|undefined,artifacts:object[]}|undefined} */
  let overflowingListing;
  /** @type {Array<{auth:string|undefined,version:string|string[]|undefined,path:string}>} */
  const githubRequests = [];
  const github = await serve(t, (request, response) => {
    const url = request.url ?? "";
    const path = url.startsWith(prefix) ? url.slice(prefix.length) : url;
    githubRequests.push({
      auth: request.headers.authorization,
      version: request.headers["x-github-api-version"],
      path,
    });
    const retry = path === commit ? retries.shift() : undefined;
    if (retry !== undefined) {
      response.writeHead(retry, { "Retry-After": "0" }).end();
    } else if (path === download) {
      response.writeHead(302, { Location: `${blob}${blobPath}` }).end();
    } else if (
      overflowingListing !== undefined &&
      (path === listing || path.startsWith(`${listing}&page=`))
    ) {
      const page =
        path === `${listing}&page=11`
          ? { ...overflowingListing, artifacts: [latestAttempt] }
          : overflowingListing;
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(page));
    } else if (Object.hasOwn(routes, path)) {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(routes[path]));
    } else {
      response.writeHead(404).end();
    }
  });
  const script = fileURLToPath(new URL("../scripts/release-coverage.mjs", import.meta.url));
  const env = {
    ...process.env,
    TMPDIR: downloadDir,
    GITHUB_REPOSITORY: plan.repository,
    GITHUB_API_URL: github,
    GITHUB_OUTPUT: output,
    GH_TOKEN: token,
    SOURCE_REF: plan.sourceRef,
    RELEASE_SOURCE: plan.releaseSource,
    OFFICIAL_VERSION: plan.officialVersion,
    FORK_REF: plan.forkRef,
    AUTOMATION_REF: plan.automationRef,
    WORKFLOW_PATH: "",
    REQUIRED_LANES: "",
    RECEIPT_NAME: name,
    EXTRA_JSON: "",
  };
  const run = () =>
    promisify(execFile)(process.execPath, [script], { cwd: root, env, timeout: 15_000 });
  const success = await run();
  assert.ok(success.stdout.endsWith(`${covered.reason}\n`));
  assert.equal(success.stderr, "");
  assert.equal(readFileSync(output, "utf8"), `covered=true\nreason=${covered.reason}\n`);
  assert.deepEqual(
    githubRequests.map(({ path }) => path),
    [commit, commit, commit, pullPath, runPath(), listing, `${listing}&page=2`, download],
  );
  for (const { auth, version } of githubRequests) {
    assert.equal(auth, `Bearer ${token}`);
    assert.equal(version, "2022-11-28");
  }
  assert.deepEqual(blobRequests, [{ auth: undefined, version: undefined, url: blobPath }]);
  assert.deepEqual(readdirSync(downloadDir), []);

  const invalidArchives = [
    {
      bytes: archive(root, JSON.stringify(receipt), { symlink: true }),
      diagnostic: "must be a single regular file",
    },
    {
      bytes: archive(root, `\r\ncovered=true\r\n::warning::${token}`),
      diagnostic: "is not valid JSON",
    },
    {
      bytes: archive(root, `${JSON.stringify(receipt)}${" ".repeat(8 * 1024 * 1024)}`),
      diagnostic: "Could not read qualification receipt from the zip archive",
    },
  ];
  let expectedOutput = `covered=true\nreason=${covered.reason}\n`;
  /** @param {string} diagnostic */
  async function assertArtifactFailure(diagnostic) {
    const failure = await run();
    assert.ok(failure.stdout.endsWith(`${missingArtifact}\n`), failure.stdout);
    assert.ok(failure.stderr.includes(diagnostic), failure.stderr);
    assert.ok(
      !failure.stderr.includes(token) && !failure.stderr.includes("private-redirect-token"),
    );
    expectedOutput += `covered=false\nreason=${missingArtifact}\n`;
    assert.equal(readFileSync(output, "utf8"), expectedOutput);
    assert.deepEqual(readdirSync(downloadDir), []);
  }
  for (const { bytes, diagnostic } of invalidArchives) {
    sendZip = (response) => {
      response.end(bytes);
    };
    await assertArtifactFailure(diagnostic);
  }

  await t.test(
    "artifact listing stops at ten full pages without using incomplete evidence",
    async () => {
      for (const total_count of [undefined, 1001]) {
        overflowingListing = { total_count, artifacts: [firstAttempt, ...fullPage.slice(1)] };
        const requestOffset = githubRequests.length;
        /** @type {number} */
        const blobOffset = blobRequests.length;
        await assertArtifactFailure("Qualification artifact listing exceeded pagination limit");
        assert.deepEqual(
          githubRequests.slice(requestOffset).map(({ path }) => path),
          [
            commit,
            pullPath,
            runPath(),
            listing,
            ...Array.from({ length: 9 }, (_, i) => `${listing}&page=${i + 2}`),
          ],
        );
        assert.equal(blobRequests.length, blobOffset);
      }
      overflowingListing = undefined;
    },
  );

  const maxZipBytes = 8 * 1024 * 1024;
  const zipLimit = "Qualification artifact zip exceeds the 8 MiB download limit";
  await t.test("oversized Content-Length is rejected even when the body is smaller", async () => {
    sendZip = (response) => {
      response
        .writeHead(200, { "Content-Length": maxZipBytes + 1, Connection: "close" })
        .end(validZip);
    };
    await assertArtifactFailure(zipLimit);
  });

  await t.test("a valid oversized zip streamed without Content-Length is rejected", async () => {
    const oversizedZip = archive(root, JSON.stringify(receipt), { storedBytes: maxZipBytes });
    assert.ok(oversizedZip.length > maxZipBytes);
    sendZip = (response) => {
      response.write(oversizedZip.subarray(0, 1024));
      response.end(oversizedZip.subarray(1024));
    };
    await assertArtifactFailure(zipLimit);
  });
});
