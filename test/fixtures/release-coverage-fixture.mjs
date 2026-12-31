import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTlsCert, listen, serveHttp } from "./http.mjs";

const coverageScript = fileURLToPath(
  new URL("../../scripts/release-coverage.mjs", import.meta.url),
);

export const covered = {
  covered: true,
  reason: "PR run 2 qualified the same tree, hosts and tooling",
};

export const reasons = {
  invalidInputs: "Invalid release coverage inputs",
  notVersion: "Not a verified version-only commit for this release source",
  singleParent: "Release commit does not have exactly one parent",
  noPr: "No merged main PR for the bump parent",
  noRun: "No matching successful PR run",
  truncatedRuns: "Workflow run search truncated before a matching qualification receipt was found",
  truncatedPulls: "Merged PR search truncated before a matching qualification receipt was found",
  missingArtifact: "Could not retrieve a qualification receipt from a matching PR run",
  inspectError: "Could not inspect PR qualification evidence",
  mismatch: "Qualification receipt mismatch: ",
};

/** @param {string} reason */
export const uncovered = (reason) => ({ covered: false, reason });
export const unused = () => assert.fail("Unexpected evidence lookup");
export const fullPage = Array.from({ length: 100 }, () => ({}));

/** @param {string} cwd @param {string[]} args @param {string} [input] */
export function git(cwd, args, input) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Release test",
    GIT_AUTHOR_EMAIL: "release-test@example.invalid",
    GIT_COMMITTER_NAME: "Release test",
    GIT_COMMITTER_EMAIL: "release-test@example.invalid",
  };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
  ]) {
    delete env[key];
  }
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
    ...(input === undefined ? {} : { input }),
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** @typedef {{ [name: string]: string | TreeEntries }} TreeEntries */

/** @param {string} cwd @param {TreeEntries} entries @returns {string} */
function writeTree(cwd, entries) {
  const lines = Object.entries(entries).map(([name, value]) =>
    typeof value === "string"
      ? `100644 blob ${git(cwd, ["hash-object", "-w", "--stdin"], value)}\t${name}`
      : `040000 tree ${writeTree(cwd, value)}\t${name}`,
  );
  return git(cwd, ["mktree"], `${lines.join("\n")}\n`);
}

/** @param {string} cwd @param {string} tree @param {readonly string[]} parents @param {string} message */
export const commitTree = (cwd, tree, parents, message) =>
  git(cwd, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-m", message]);

/** @param {string} root */
export function createCoverageRepo(root) {
  const source = join(root, "extension");
  mkdirSync(source, { recursive: true });
  git(source, ["init", "--quiet", "--initial-branch=main"]);
  return source;
}

/** @param {string} source @param {{ previous?: string, current?: string, manifestPatch?: Record<string, unknown>, lockVersion?: string, lockRootVersion?: string, largeLock?: boolean }} [options] */
export function createBump(
  source,
  {
    previous = "1.0.0",
    current = "1.0.1",
    manifestPatch = {},
    lockVersion,
    lockRootVersion,
    largeLock = false,
  } = {},
) {
  const pad = largeLock ? { "node_modules/pad": { integrity: "x".repeat(1_050_000) } } : {};
  /** @param {string} version @param {string} [rootVersion] */
  const lock = (version, rootVersion = version) =>
    `${JSON.stringify({ version, packages: { "": { version: rootVersion }, ...pad } })}\n`;
  /** @param {string} version @param {Record<string, unknown>} [extra] */
  const pkg = (version, extra = {}) =>
    `${JSON.stringify({ name: "pi-oracle", version, ...extra })}\n`;

  const prevFiles = { "package.json": pkg(previous), "package-lock.json": lock(previous) };
  const releaseSource = commitTree(source, writeTree(source, prevFiles), [], "First merged PR");
  const testedTree = writeTree(source, {
    ...prevFiles,
    "changelog.d": { "fix.md": "Fix something." },
  });
  const parent = commitTree(source, testedTree, [releaseSource], "Another merged PR");
  const bumpTree = writeTree(source, {
    "package.json": pkg(current, manifestPatch),
    "package-lock.json": lock(lockVersion ?? current, lockRootVersion ?? current),
    "CHANGELOG.md": `## ${current}\n\nFix something.\n`,
  });
  const bump = `chore(release): ${current}\n\n<!-- pi-npm-source: ${releaseSource} -->`;
  const sourceRef = commitTree(source, bumpTree, [parent], bump);
  const hosts = {
    officialVersion: "1.10.0",
    forkRef: "a".repeat(40),
    automationRef: "b".repeat(40),
  };
  /** @type {import("../../scripts/release-coverage.mjs").Plan} */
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
  /** @param {string} [head] */
  const runPath = (head = prHead) =>
    `actions/workflows/${workflow.path.split("/").at(-1) ?? ""}/runs?event=pull_request&status=success&head_sha=${head}&per_page=100`;
  /** @param {string} path */
  function api(path) {
    if (path === `commits/${sourceRef}`) {
      return bot;
    }
    if (path === pullPath) {
      return [pull];
    }
    assert.equal(path, runPath());
    return { total_count: 1, workflow_runs: [workflow] };
  }
  return { plan, parent, bump, bumpTree, receipt, workflow, bot, pull, pullPath, runPath, api };
}

/** @param {string} root @param {string} content @param {{ symlink?: boolean, storedBytes?: number, entries?: "duplicate" | "missing" }} [options] */
export function createReceiptZip(
  root,
  content,
  { symlink = false, storedBytes = 0, entries } = {},
) {
  const dir = mkdtempSync(join(root, "artifact-"));
  const filename = "qualification-receipt.json";
  const otherName = `x${filename.slice(1)}`;
  const entry = entries === "missing" ? otherName : filename;
  if (symlink) {
    symlinkSync(content, join(dir, entry));
  } else {
    writeFileSync(join(dir, entry), content);
  }
  const zip = join(dir, "receipt.zip");
  const args = ["-qy", zip, entry];
  if (entries === "duplicate") {
    writeFileSync(join(dir, otherName), content);
    args.push(otherName);
  }
  if (storedBytes > 0) {
    writeFileSync(join(dir, "payload.bin"), Buffer.alloc(storedBytes));
    args.push("-0", "payload.bin");
  }
  execFileSync("zip", args, { cwd: dir, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  const bytes = readFileSync(zip);
  if (entries === "duplicate") {
    const local = bytes.indexOf(otherName);
    const central = bytes.indexOf(otherName, local + otherName.length);
    assert.ok(local >= 0 && central > local);
    bytes.write(filename, local, "ascii");
    bytes.write(filename, central, "ascii");
  }
  return bytes;
}

/** @param {import("node:test").TestContext} t */
export async function createCliHarness(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-release-coverage-cli-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { plan, receipt, api, runPath, pullPath } = createBump(createCoverageRepo(root));
  const receiptName = "qualification & hosts";
  const token = "local-fake-token";
  const output = join(root, "output");
  const downloadDir = join(root, "tmp");
  mkdirSync(downloadDir);
  const validZip = createReceiptZip(root, JSON.stringify(receipt));
  const blobPath = "/archive?signature=private-redirect-token";
  const prefix = `/repos/${plan.repository}/`;
  const listing = `actions/runs/2/artifacts?name=${encodeURIComponent(receiptName)}&per_page=100`;
  const commit = `commits/${plan.sourceRef}`;
  const first = { id: 90, name: receiptName, created_at: "2026-12-01T10:00:00Z", expired: false };
  const tied = { ...first, id: 14, created_at: "2026-12-02T10:00:00Z" };
  const latest = { ...tied, id: 23 };
  const expired = { ...latest, id: 99, created_at: "2026-12-03T10:00:00Z", expired: true };
  const wrongName = { ...expired, name: "another-artifact", expired: false };
  const download = `actions/artifacts/${latest.id}/zip`;

  /** @type {(response: import("node:http").ServerResponse) => void} */
  const defaultZip = (response) => {
    response.end(validZip);
  };
  /** @type {{ sendZip: (response: import("node:http").ServerResponse) => void, sendRedirect: (response: import("node:http").ServerResponse) => void, fullListingPage: object | undefined, retries: number[], routes: Record<string, unknown> }} */
  const state = {
    sendZip: defaultZip,
    sendRedirect: () => {},
    fullListingPage: undefined,
    retries: [],
    routes: {
      [commit]: api(commit),
      [pullPath]: api(pullPath),
      [runPath()]: api(runPath()),
      [listing]: { total_count: 105, artifacts: [first, ...fullPage.slice(1)] },
      [`${listing}&page=2`]: {
        total_count: 105,
        artifacts: [wrongName, expired, tied, latest, { ...latest, id: 10 }],
      },
    },
  };
  /** @type {Array<{ auth: string | undefined, version: string | string[] | undefined, url: string | undefined }>} */
  const blobRequests = [];
  const blob = await serveHttp(t, (request, response) => {
    blobRequests.push({
      auth: request.headers.authorization,
      version: request.headers["x-github-api-version"],
      url: request.url,
    });
    state.sendZip(response);
  });
  /** @type {(response: import("node:http").ServerResponse) => void} */
  const defaultRedirect = (response) => {
    response.writeHead(302, { Location: `${blob}${blobPath}` }).end();
  };
  state.sendRedirect = defaultRedirect;

  /** @type {Array<{ auth: string | undefined, version: string | string[] | undefined, path: string }>} */
  const githubRequests = [];
  const tls = createTlsCert(mkdtempSync(join(root, "tls-")), "127.0.0.1", "IP:127.0.0.1");
  const githubPort = await listen(
    t,
    createHttpsServer({ key: tls.key, cert: tls.cert }, (request, response) => {
      const url = request.url ?? "";
      const path = url.startsWith(prefix) ? url.slice(prefix.length) : url;
      githubRequests.push({
        auth: request.headers.authorization,
        version: request.headers["x-github-api-version"],
        path,
      });
      const retry = path === commit ? state.retries.shift() : undefined;
      if (retry !== undefined) {
        response.writeHead(retry, { "Retry-After": "0" }).end();
      } else if (path === download) {
        state.sendRedirect(response);
      } else if (
        state.fullListingPage !== undefined &&
        (path === listing || path.startsWith(`${listing}&page=`))
      ) {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(state.fullListingPage));
      } else if (Object.hasOwn(state.routes, path)) {
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify(state.routes[path]));
      } else {
        response.writeHead(404).end();
      }
    }),
  );

  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: tls.certPath,
    TMPDIR: downloadDir,
    GITHUB_REPOSITORY: plan.repository,
    GITHUB_API_URL: `https://127.0.0.1:${githubPort}`,
    GITHUB_OUTPUT: output,
    GH_TOKEN: token,
    SOURCE_REF: plan.sourceRef,
    RELEASE_SOURCE: plan.releaseSource,
    OFFICIAL_VERSION: plan.officialVersion,
    FORK_REF: plan.forkRef,
    AUTOMATION_REF: plan.automationRef,
    WORKFLOW_PATH: "",
    REQUIRED_LANES: "",
    RECEIPT_NAME: receiptName,
    EXTRA_JSON: "",
  };
  /** @param {NodeJS.ProcessEnv} [overrides] */
  const runCli = (overrides = {}) => {
    writeFileSync(output, "");
    return promisify(execFile)(process.execPath, [coverageScript], {
      cwd: root,
      env: { ...env, ...overrides },
      timeout: 15_000,
    });
  };
  /** @param {{ covered: boolean, reason: string }} result @param {string} [diagnostic] */
  async function assertCli(result, diagnostic) {
    const evidence = await runCli();
    assert.equal(evidence.stdout.replaceAll(/^\$ git [^\r\n]+\n/gm, ""), `${result.reason}\n`);
    if (diagnostic === undefined) {
      assert.equal(evidence.stderr, "");
    } else {
      assert.ok(evidence.stderr.includes(diagnostic), evidence.stderr);
      assert.ok(
        !evidence.stderr.includes(token) && !evidence.stderr.includes("private-redirect-token"),
      );
    }
    assert.equal(
      readFileSync(output, "utf8"),
      `covered=${result.covered}\nreason=${result.reason}\n`,
    );
    assert.deepEqual(readdirSync(downloadDir), []);
  }
  /** @param {string} diagnostic */
  const assertArtifactFailure = (diagnostic) =>
    assertCli(uncovered(reasons.missingArtifact), diagnostic);

  return {
    root,
    token,
    receipt,
    validZip,
    blob,
    blobPath,
    commit,
    runPath,
    listing,
    download,
    latest,
    tied,
    expired,
    wrongName,
    state,
    defaultZip,
    defaultRedirect,
    githubRequests,
    blobRequests,
    runCli,
    assertCli,
    assertArtifactFailure,
  };
}
