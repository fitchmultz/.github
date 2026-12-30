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
import { createServer as createHttpsServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { deflateSync, gzipSync } from "node:zlib";
import { releaseCoverage } from "../scripts/release-coverage.mjs";
import { releaseFetch } from "../scripts/release-fetch.mjs";
import { git, write } from "./fixtures/npm-version-harness.mjs";

const covered = { covered: true, reason: "PR run 2 qualified the same tree, hosts and tooling" };
const invalidInputs = "Invalid release coverage inputs";
const notVersion = "Not a verified version-only commit for this release source";
const noPr = "No merged main PR for the bump parent";
const noRun = "No matching successful PR run";
const truncated = "Workflow run search truncated before a matching qualification receipt was found";
const truncatedPulls =
  "Merged PR search truncated before a matching qualification receipt was found";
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
  assert.notEqual(parent, plan.releaseSource);
  assert.deepEqual(
    await releaseCoverage(plan, api, () => ({
      ...receipt,
      prBase: parent,
      lanes: [...receipt.lanes, { os: "macos-latest", host: "official", node: "26" }],
    })),
    covered,
  );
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
    ["lanes", { lanes: receipt.lanes.map((lane) => ({ ...lane, label: "extra property" })) }],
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
  const { plan, receipt, api, pullPath, pull, runPath, workflow } = fixture(t);
  const firstHead = "e".repeat(40);
  const firstPull = { ...pull, head: { sha: firstHead } };
  /** @type {string[]} */
  const paths = [];
  const receiptFor = t.mock.fn((/** @type {number} */ id) =>
    id === 1 ? { ...receipt, prHead: firstHead, testedTree: "f".repeat(40) } : receipt,
  );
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
          return { workflow_runs: [{ ...workflow, id: 1, head_sha: firstHead }] };
        }
        return api(path);
      },
      receiptFor,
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
  assert.deepEqual(
    receiptFor.mock.calls.map(({ arguments: args }) => args[0]),
    [1, 2],
  );
});

await test("ten full associated PR pages do not prove that merged head evidence is absent", async (t) => {
  const { plan, receipt, api, pullPath, pull, runPath } = fixture(t);
  for (const { firstPage, findRun, expected } of [
    { firstPage: fullPage, findRun: false, expected: uncovered(truncatedPulls) },
    {
      firstPage: [pull, ...fullPage.slice(1)],
      findRun: false,
      expected: uncovered(truncatedPulls),
    },
    { firstPage: [pull, ...fullPage.slice(1)], findRun: true, expected: covered },
  ]) {
    const queries = t.mock.fn((/** @type {string} */ path) => {
      if (path === pullPath) {
        return firstPage;
      }
      if (path.startsWith(`${pullPath}&page=`)) {
        return fullPage;
      }
      return path === runPath() && !findRun ? { workflow_runs: [] } : api(path);
    });
    assert.deepEqual(await releaseCoverage(plan, queries, () => receipt), expected);
    assert.deepEqual(
      queries.mock.calls
        .map(({ arguments: [path] }) => path)
        .filter((path) => path.startsWith(pullPath)),
      [pullPath, ...Array.from({ length: 9 }, (_, i) => `${pullPath}&page=${i + 2}`)],
    );
  }
});

await test("truncated evidence takes precedence over mismatched receipts and artifact failures", async (t) => {
  const { plan, receipt, api, runPath, workflow } = fixture(t);
  for (const { total_count, reason } of [
    { total_count: 3, reason: truncated },
    { total_count: 2, reason: `${mismatch}testedTree` },
  ]) {
    const receiptFor = t.mock.fn((/** @type {number} */ id) => {
      if (id === 1) {
        throw new Error("Artifact expired");
      }
      return { ...receipt, testedTree: "f".repeat(40) };
    });
    assert.deepEqual(
      await releaseCoverage(
        plan,
        (path) =>
          path === runPath()
            ? { total_count, workflow_runs: [{ ...workflow, id: 1 }, workflow] }
            : api(path),
        receiptFor,
      ),
      uncovered(reason),
    );
    assert.deepEqual(
      receiptFor.mock.calls.map(({ arguments: args }) => args[0]),
      [1, 2],
    );
  }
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
    { repository: "fitchmultz/not-in-fleet" },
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

await test("unchanged versions, mismatched lock versions and a different source marker cannot reuse qualification", async (t) => {
  const unchanged = fixture(t, { current: "1.0.0" });
  const incorrectLock = (/** @type {string} */ version, /** @type {string} */ rootVersion) =>
    fixture(t, {
      change: (source) =>
        write(join(source, "package-lock.json"), {
          version,
          packages: { "": { version: rootVersion } },
        }),
    });
  const noApi = t.mock.fn(unused);
  for (const { plan } of [
    unchanged,
    incorrectLock("1.0.0", "1.0.1"),
    incorrectLock("1.0.1", "1.0.0"),
  ]) {
    assert.deepEqual(await releaseCoverage(plan, noApi, unused), uncovered(notVersion));
  }
  assert.equal(noApi.mock.callCount(), 0);
  const { plan, parent, api, receipt } = fixture(t);
  assert.deepEqual(await releaseCoverage(plan, api, () => receipt), covered);
  const inspect = t.mock.fn(api);
  assert.deepEqual(
    await releaseCoverage({ ...plan, releaseSource: parent }, inspect, unused),
    uncovered(notVersion),
  );
  assert.deepEqual(
    inspect.mock.calls.map(({ arguments: args }) => args[0]),
    [`commits/${plan.sourceRef}`],
  );
});

await test("inspection diagnostics sanitize the message and cause name and code without logging cause contents", async (t) => {
  const { plan, api, pullPath } = fixture(t);
  const token = "private-coverage-token";
  const previous = process.env["GH_TOKEN"];
  process.env["GH_TOKEN"] = token;
  t.after(() => {
    if (previous === undefined) {
      delete process.env["GH_TOKEN"];
    } else {
      process.env["GH_TOKEN"] = previous;
    }
  });
  const log = t.mock.method(console, "error", () => {});
  const cause = Object.assign(new Error("private receipt contents"), {
    name: "\u001B[31mTransportError\u001B[0m",
    code: `EPIPE\r\n${token}`,
  });
  const reason = "Could not inspect PR qualification evidence";
  assert.deepEqual(
    await releaseCoverage(
      plan,
      (path) => {
        if (path === pullPath) {
          throw new Error(`\u001B[31mFailed\u001B[0m\r\n::warning::${token}`, { cause });
        }
        return api(path);
      },
      unused,
    ),
    uncovered(reason),
  );
  assert.deepEqual(
    log.mock.calls.map(({ arguments: args }) => args),
    [[`${reason}: Failed ::warning::[redacted] (cause: TransportError, EPIPE [redacted])`]],
  );
});

/** @param {import("node:test").TestContext} t @param {import("node:http").Server|import("node:https").Server} server @param {string} host */
async function listen(t, server, host) {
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
        server.closeAllConnections();
      }),
  );
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
}

/** @param {import("node:test").TestContext} t @param {string} root @param {import("node:http").RequestListener} handler */
async function serveHttps(t, root, handler) {
  const dir = mkdtempSync(join(root, "tls-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, stdio: "pipe" },
  );
  const port = await listen(
    t,
    createHttpsServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, handler),
    "127.0.0.1",
  );
  return { url: `https://127.0.0.1:${port}`, certPath };
}

/** @param {import("node:test").TestContext} t @param {import("node:http").RequestListener} handler */
async function serve(t, handler) {
  return `http://127.0.0.1:${await listen(t, createServer(handler), "127.0.0.1")}`;
}

/** @param {string} root @param {string} json @param {{symlink?:boolean,storedBytes?:number,entries?:"duplicate"|"missing"}} [options] */
function archive(root, json, { symlink = false, storedBytes = 0, entries } = {}) {
  const dir = mkdtempSync(join(root, "artifact-"));
  const filename = "qualification-receipt.json";
  const otherName = `x${filename.slice(1)}`;
  const entry = entries === "missing" ? otherName : filename;
  if (symlink) {
    symlinkSync(json, join(dir, entry));
  } else {
    writeFileSync(join(dir, entry), json);
  }
  const zip = join(dir, "receipt.zip");
  const args = ["-qy", zip, entry];
  if (entries === "duplicate") {
    writeFileSync(join(dir, otherName), json);
    args.push(otherName);
  }
  if (storedBytes > 0) {
    writeFileSync(join(dir, "payload.bin"), Buffer.alloc(storedBytes));
    args.push("-0", "payload.bin");
  }
  execFileSync("zip", args, {
    cwd: dir,
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const bytes = readFileSync(zip);
  if (entries === "duplicate") {
    // zip replaces same-name entries. Rename the second file in its local and central directory
    // headers without changing its length or touching the file data.
    const local = bytes.indexOf(otherName);
    const central = bytes.indexOf(otherName, local + otherName.length);
    assert.ok(local >= 0 && central > local);
    bytes.write(filename, local, "ascii");
    bytes.write(filename, central, "ascii");
  }
  return bytes;
}

await test("pinned redirects accept zero-byte compressed bodies and use undotted TLS SNI", async (t) => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) =>
        entry?.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."),
    )?.address;
  if (address === undefined) {
    t.skip("Requires a non-loopback IPv4 interface for the pinned redirect fixture");
    return;
  }
  const hostname = "coverage-redirect.invalid";
  const dir = mkdtempSync(join(tmpdir(), "pi-coverage-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, stdio: "pipe" },
  );
  const cert = readFileSync(certPath, "utf8");
  const roots = getCACertificates();
  setDefaultCACertificates([...roots, cert]);
  t.after(() => setDefaultCACertificates(roots));
  const stalledClosed = Promise.withResolvers();
  const target = createHttpsServer({ key: readFileSync(keyPath), cert }, (incoming, response) => {
    const path = incoming.url ?? "/";
    if (path === "/stacked") {
      assert.ok(incoming.socket instanceof TLSSocket);
      response.writeHead(200, { "Content-Encoding": "gzip, deflate" });
      response.end(deflateSync(gzipSync(String(incoming.socket.servername))));
    } else if (path === "/truncated") {
      response.writeHead(200, { "Content-Encoding": "gzip" });
      response.end(gzipSync("incomplete gzip").subarray(0, -1));
    } else if (path === "/stalled") {
      response.once("close", () => stalledClosed.resolve(undefined));
      response.writeHead(200, { "Content-Encoding": "gzip" }).flushHeaders();
    } else {
      const [encoding, framing] = path.slice(1).split("/");
      response.setHeader("Content-Encoding", encoding ?? "");
      if (framing === "chunked") {
        response.setHeader("Transfer-Encoding", "chunked");
      } else if (framing === "close") {
        response.useChunkedEncodingByDefault = false;
        response.setHeader("Connection", "close");
      } else {
        response.setHeader("Content-Length", "0");
      }
      response.writeHead(200).end();
    }
  });
  const targetPort = await listen(t, target, address);
  const origin = createServer((incoming, response) => {
    const path = incoming.url ?? "/";
    const host = path === "/stacked" ? `${hostname}.` : hostname;
    response.writeHead(302, { Location: `https://${host}:${targetPort}${path}` }).end();
  });
  const originPort = await listen(t, origin, address);
  const fetchPath = (
    /** @type {string} */ path,
    dnsName = hostname,
    signal = AbortSignal.timeout(3_000),
  ) =>
    releaseFetch("GitHub", `http://${address}:${originPort}/${path}`, {
      signal,
      lookup: async (name) => {
        assert.equal(name, dnsName);
        return [{ address }];
      },
    });
  await t.test("compressed zero-byte bodies do not reach the decoder", async () => {
    for (const encoding of ["gzip", "deflate", "br"]) {
      const response = await fetchPath(encoding);
      assert.equal(await response.text(), "", encoding);
      assert.equal(response.headers.has("content-encoding"), false);
      assert.equal(response.headers.has("content-length"), false);
    }
  });
  await t.test("zero-byte compressed bodies without a content length decode as empty", async () => {
    const chunked = await fetchPath("gzip/chunked");
    assert.equal(chunked.headers.get("transfer-encoding"), "chunked");
    assert.equal(await chunked.text(), "");

    const closeDelimited = await fetchPath("gzip/close");
    assert.equal(closeDelimited.headers.has("transfer-encoding"), false);
    assert.equal(await closeDelimited.text(), "");
  });
  await t.test("a nonempty truncated gzip still reports a decompression error", async () => {
    const response = await fetchPath("truncated");
    await assert.rejects(response.text(), { code: "Z_BUF_ERROR" });
  });
  await t.test(
    "canceling before compressed bytes arrive closes the socket",
    { timeout: 3_000 },
    async () => {
      const response = await fetchPath("stalled", hostname, new AbortController().signal);
      assert.ok(response.body);
      await response.body.cancel();
      await stalledClosed.promise;
    },
  );
  await t.test(
    "DNS keeps the trailing dot, SNI strips it, and stacked encodings still decode",
    async () => {
      const response = await fetchPath("stacked", `${hostname}.`);
      assert.equal(await response.text(), hostname);
    },
  );
});

await test("a non-retried HTTP error honors caller abort during body discard", async (t) => {
  const controller = new AbortController();
  const reason = new Error("Canceled during HTTP error body discard");
  const discard = t.mock.fn(() => controller.abort(reason));
  const fetch = t.mock.fn(
    async () => new Response(new ReadableStream({ cancel: discard }), { status: 404 }),
  );
  const url = "https://example.invalid/commit?signature=private-token";
  await assert.rejects(releaseFetch("GitHub", url, { fetch, signal: controller.signal }), {
    message: "GitHub GET https://example.invalid/commit: transport failed",
    cause: reason,
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(discard.mock.callCount(), 1);
});

await test("releaseFetch passes through an already aborted signal without starting an attempt timer", async (t) => {
  const reason = new Error("Canceled before fetch");
  const signal = AbortSignal.abort(reason);
  const fetch = t.mock.fn(
    async (/** @type {string|URL|Request} */ _url, /** @type {RequestInit|undefined} */ init) => {
      assert.equal(init?.signal, signal);
      init.signal.throwIfAborted();
      assert.fail("Fetch received a live signal");
    },
  );
  const timeout = t.mock.method(AbortSignal, "timeout", () =>
    assert.fail("Started an attempt timer"),
  );
  await assert.rejects(
    releaseFetch("GitHub", "https://example.invalid/commit", {
      fetch,
      signal,
      attemptTimeoutMs: 100,
    }),
    { cause: reason },
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(timeout.mock.callCount(), 0);
});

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
  const lowerTie = { ...latestAttempt, id: 10 };
  const download = `actions/artifacts/${latestAttempt.id}/zip`;
  const expired = { ...latestAttempt, id: 99, created_at: "2026-12-03T10:00:00Z", expired: true };
  const wrongName = { ...expired, name: "another-artifact", expired: false };
  const blobPath = "/archive?signature=private-redirect-token";
  /** @type {(response:import("node:http").ServerResponse)=>void} */
  let sendRedirect = (response) => {
    response.writeHead(302, { Location: `${blob}${blobPath}` }).end();
  };
  /** @type {Record<string,unknown>} */
  const routes = {
    [commit]: api(commit),
    [pullPath]: api(pullPath),
    [runPath()]: api(runPath()),
    [listing]: { total_count: 105, artifacts: [firstAttempt, ...fullPage.slice(1)] },
    [`${listing}&page=2`]: {
      total_count: 105,
      artifacts: [wrongName, expired, tiedAttempt, latestAttempt, lowerTie],
    },
  };
  const retries = [429, 503];
  /** @type {object|undefined} */
  let fullListingPage;
  /** @type {Array<{auth:string|undefined,version:string|string[]|undefined,path:string}>} */
  const githubRequests = [];
  const { url: github, certPath } = await serveHttps(t, root, (request, response) => {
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
      sendRedirect(response);
    } else if (
      fullListingPage !== undefined &&
      (path === listing || path.startsWith(`${listing}&page=`))
    ) {
      response
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(fullListingPage));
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
    NODE_EXTRA_CA_CERTS: certPath,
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
  let expectedOutput = "";
  /** @param {{covered:boolean,reason:string}} result @param {string} [diagnostic] */
  async function assertCli(result, diagnostic) {
    const evidence = await run();
    // The shared command runner also traces Git commands on stdout.
    assert.equal(evidence.stdout.replaceAll(/^\$ git [^\r\n]+\n/gm, ""), `${result.reason}\n`);
    if (diagnostic === undefined) {
      assert.equal(evidence.stderr, "");
    } else {
      assert.ok(evidence.stderr.includes(diagnostic), evidence.stderr);
      assert.ok(
        !evidence.stderr.includes(token) && !evidence.stderr.includes("private-redirect-token"),
      );
    }
    expectedOutput += `covered=${result.covered}\nreason=${result.reason}\n`;
    assert.equal(readFileSync(output, "utf8"), expectedOutput);
    assert.deepEqual(readdirSync(downloadDir), []);
  }
  /** @param {string} diagnostic */
  const assertArtifactFailure = (diagnostic) => assertCli(uncovered(missingArtifact), diagnostic);
  await assertCli(covered);
  assert.deepEqual(
    githubRequests.map(({ path }) => path),
    [commit, commit, commit, pullPath, runPath(), listing, `${listing}&page=2`, download],
  );
  for (const { auth, version } of githubRequests) {
    assert.equal(auth, `Bearer ${token}`);
    assert.equal(version, "2022-11-28");
  }
  assert.deepEqual(blobRequests, [{ auth: undefined, version: undefined, url: blobPath }]);

  const invalidArchives = [
    {
      bytes: archive(root, JSON.stringify(receipt), { symlink: true }),
      diagnostic: "must be a single regular file",
    },
    {
      bytes: archive(root, JSON.stringify(receipt), { entries: "duplicate" }),
      diagnostic: "must be a single regular file",
    },
    {
      bytes: archive(root, JSON.stringify(receipt), { entries: "missing" }),
      diagnostic:
        "Could not read qualification receipt from the zip archive (status: 11, signal: null)",
    },
    {
      bytes: archive(root, `\r\ncovered=true\r\n::warning::${token}`),
      diagnostic: "is not valid JSON",
    },
    {
      bytes: archive(root, `${JSON.stringify(receipt)}${" ".repeat(8 * 1024 * 1024)}`),
      diagnostic: "spawnSync unzip ENOBUFS",
    },
  ];
  for (const { bytes, diagnostic } of invalidArchives) {
    sendZip = (response) => {
      response.end(bytes);
    };
    await assertArtifactFailure(diagnostic);
  }

  await t.test(
    "artifact listing distinguishes the exact 1000-entry boundary from incomplete evidence",
    async () => {
      sendZip = (response) => {
        response.end(validZip);
      };
      for (const total_count of [undefined, 1001, 1000]) {
        fullListingPage = { total_count, artifacts: [latestAttempt, ...fullPage.slice(1)] };
        const requestOffset = githubRequests.length;
        /** @type {number} */
        const blobOffset = blobRequests.length;
        const complete = total_count === 1000;
        if (complete) {
          await assertCli(covered);
        } else {
          await assertArtifactFailure("Qualification artifact listing exceeded pagination limit");
        }
        assert.deepEqual(
          githubRequests.slice(requestOffset).map(({ path }) => path),
          [
            commit,
            pullPath,
            runPath(),
            listing,
            ...Array.from({ length: 9 }, (_, i) => `${listing}&page=${i + 2}`),
            ...(complete ? [download] : []),
          ],
        );
        assert.equal(blobRequests.length, blobOffset + Number(complete));
      }
      fullListingPage = undefined;
    },
  );

  await t.test(
    "incomplete listings, unavailable artifacts and malformed metadata never reach storage",
    async () => {
      const second = `${listing}&page=2`;
      const firstPage = routes[listing];
      const secondPage = routes[second];
      const blobOffset = blobRequests.length;
      routes[second] = { artifacts: [wrongName, expired, tiedAttempt, latestAttempt] };
      await assertArtifactFailure("Qualification artifact listing is incomplete");
      for (const { artifacts, diagnostic } of [
        { artifacts: [expired, wrongName], diagnostic: "No retained qualification artifact" },
        {
          artifacts: [{ ...latestAttempt, id: 0 }],
          diagnostic: "Invalid qualification artifact metadata",
        },
        {
          artifacts: [{ ...latestAttempt, created_at: "not-a-date" }],
          diagnostic: "Invalid qualification artifact metadata",
        },
      ]) {
        routes[listing] = { total_count: artifacts.length, artifacts };
        await assertArtifactFailure(diagnostic);
      }
      assert.equal(blobRequests.length, blobOffset);
      routes[listing] = firstPage;
      routes[second] = secondPage;
    },
  );

  await t.test("unexpected download responses do not disclose the signed storage URL", async () => {
    const normalRedirect = sendRedirect;
    const blobOffset = blobRequests.length;
    sendRedirect = (response) => {
      response.writeHead(200, { Location: `${blob}${blobPath}` });
      response.flushHeaders();
    };
    await assertArtifactFailure("Expected an artifact download redirect; GitHub returned HTTP 200");
    sendRedirect = (response) => {
      response.writeHead(302).end();
    };
    await assertArtifactFailure("Expected an artifact download redirect; GitHub returned HTTP 302");
    sendRedirect = (response) => {
      response.writeHead(302, { Location: `file:///archive${blobPath}` }).end();
    };
    await assertArtifactFailure("Could not reach qualification artifact storage");
    assert.equal(blobRequests.length, blobOffset);

    sendRedirect = normalRedirect;
    sendZip = (response) => {
      response.writeHead(500).end("private-redirect-token");
    };
    await assertArtifactFailure("Artifact storage returned HTTP 500");
    assert.equal(blobRequests.length, blobOffset + 1);
  });

  await t.test(
    "CLI inspection identifies a GitHub 404 by relative GET path and writes coverage outputs",
    async () => {
      const route = runPath();
      const saved = routes[route];
      delete routes[route];
      await assertCli(
        uncovered("Could not inspect PR qualification evidence"),
        `GitHub GET ${route}: HTTP 404`,
      );
      routes[route] = saved;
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

  await t.test(
    "CLI rejects non-HTTPS GITHUB_API_URL with exit code 1 before sending bearer credentials",
    async () => {
      let leaked = false;
      const insecure = await serve(t, (_request, response) => {
        leaked = true;
        response.writeHead(200).end("{}");
      });
      for (const badApiUrl of [
        insecure,
        "http://api.github.com",
        "https://user:pass@api.github.com",
      ]) {
        await assert.rejects(
          promisify(execFile)(process.execPath, [script], {
            cwd: root,
            env: { ...env, GITHUB_API_URL: badApiUrl },
            timeout: 15_000,
          }),
          (error) => {
            assert.ok(error instanceof Error && "code" in error && error.code === 1);
            assert.ok(
              "stderr" in error &&
                typeof error.stderr === "string" &&
                error.stderr.includes("GITHUB_API_URL must be an HTTPS URL without credentials"),
            );
            assert.ok(!error.stderr.includes(token));
            return true;
          },
        );
      }
      assert.equal(leaked, false);
    },
  );
});
