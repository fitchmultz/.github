import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { writeJson } from "../../scripts/json-io.mjs";
import { codingAgent } from "../../scripts/npm-registry.mjs";
import { packResult } from "../../scripts/npm-package.mjs";
import { officialHost } from "./official-host.mjs";

export const cliPath = fileURLToPath(new URL("../../scripts/npm-release.mjs", import.meta.url));
const gnuTarDir =
  process.platform === "darwin" && existsSync("/opt/homebrew/opt/gnu-tar/libexec/gnubin/tar")
    ? "/opt/homebrew/opt/gnu-tar/libexec/gnubin"
    : undefined;

/** @param {string} [current] */
export const gnuTarPath = (current = process.env["PATH"] ?? "") =>
  gnuTarDir === undefined ? current : `${gnuTarDir}${delimiter}${current}`;

export const repository = "fitchmultz/pi-oracle";
export const name = "pi-oracle";
export const repositoryUrl = `git+https://github.com/${repository}.git`;
export const forkRef = "b".repeat(40);

/** @param {string} path */
export const fileSha256Hex = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** @param {string} path */
export const digestSha256 = (path) => `sha256:${fileSha256Hex(path)}`;

/** @param {string} path */
export const sha512Sri = (path) =>
  `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;

/** @param {import("node:test").TestContext} t */
export function virtualClock(t) {
  let elapsed = 0;
  /** @param {number} delay */
  const advance = (delay) => {
    elapsed += delay;
  };
  t.mock.method(Date, "now", () => elapsed);
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    advance(delay);
  });
  t.mock.method(
    globalThis,
    "setTimeout",
    (/** @type {()=>void} */ callback, /** @type {number} */ delay) => {
      advance(delay);
      callback();
    },
  );
  return advance;
}

/** @param {NodeJS.ProcessEnv | undefined} env */
export function assertIsolatedTarEnv(env) {
  assert.ok(env, "tar must run with an explicit isolated environment");
  for (const key of [
    "NPM_BOOTSTRAP_TOKEN",
    "NODE_AUTH_TOKEN",
    "NPM_TOKEN",
    "GH_TOKEN",
    "RELEASE_TAG_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "RUNNER_ENVIRONMENT",
    "AWS_SECRET_ACCESS_KEY",
    "TAR_OPTIONS",
  ]) {
    assert.equal(env[key], undefined, `tar must not inherit ${key}`);
  }
}

/** @param {string} command @param {string[]} args @param {string} cwd */
export function exec(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** @typedef {{root:string,source:string,ref:string,repository:string,name:string,version:string,output:string,bumpRef?:string}} Fixture */
/** @typedef {{name:string,maintainers:{name:string}[],"dist-tags":{latest:string},versions:Record<string,Record<string,unknown>>}} Metadata */
/** @typedef {{data?:Metadata|null|(()=>unknown),commitRecord?:object|undefined,draft?:{draft:boolean,body:string},releasePages?:object[][]|undefined,releaseStatus?:number,status?:number|(()=>number),args?:string[],environment?:NodeJS.ProcessEnv,published?:Record<string,unknown>|(()=>unknown),publishedStatus?:number|(()=>number)}} Inputs */

/** @param {import("node:test").TestContext} t @returns {Fixture} */
export function fixture(
  t,
  version = "4.0.1",
  changelog = `## ${version} - 2026-10-04\n\nFix copying a selected message.\n\n## 4.0.0\n\nEarlier release.\n`,
  repo = repository,
  packageName = name,
) {
  const root = mkdtempSync(join(tmpdir(), "npm-release-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  writeJson(join(source, "package.json"), {
    name: packageName,
    version,
    repository: { type: "git", url: `git+https://github.com/${repo}.git` },
    scripts: { prepublishOnly: `node -e 'require("fs").writeFileSync("published", "unexpected")'` },
  });
  writeFileSync(join(source, "CHANGELOG.md"), changelog);
  exec("git", ["init", "--quiet", "--initial-branch=main"], source);
  exec("git", ["config", "user.name", "Release test"], source);
  exec("git", ["config", "user.email", "release-test@example.invalid"], source);
  exec("git", ["add", "."], source);
  exec("git", ["commit", "--quiet", "-m", "Release fixture"], source);
  const ref = exec("git", ["rev-parse", "HEAD"], source);
  return {
    root,
    source,
    ref,
    repository: repo,
    name: packageName,
    version,
    output: join(root, "output"),
  };
}

/** @param {Fixture} f */
export function versionCommit(f) {
  mkdirSync(join(f.source, ".github", "workflows"), { recursive: true });
  writeFileSync(join(f.source, ".github", "workflows", "npm-version.yml"), "name: npm version\n");
  exec("git", ["add", ".github/workflows/npm-version.yml"], f.source);
  exec("git", ["commit", "--quiet", "-m", "Enable automatic versioning"], f.source);
  const trigger = exec("git", ["rev-parse", "HEAD"], f.source);
  exec(
    "git",
    [
      "commit",
      "--allow-empty",
      "--quiet",
      "-m",
      `chore(release): ${f.version}`,
      "-m",
      `<!-- pi-npm-source: ${trigger} -->`,
    ],
    f.source,
  );
  const ref = exec("git", ["rev-parse", "HEAD"], f.source);
  return { ...f, trigger, ref };
}

/** @returns {Metadata} */
export function metadata(latest = "4.0.0") {
  return {
    name,
    maintainers: [{ name: "fitchmultz" }],
    "dist-tags": { latest },
    versions: {
      [latest]: { name, version: latest, repository: { type: "git", url: repositoryUrl } },
    },
  };
}

// The dynamically imported CLI sets process.exitCode during evaluation.
const cliFailed = () => process.exitCode === 1;

// Execute the real CLI entry point, including Git cleanliness, HTTP response handling and workflow outputs.
// HTTP and publication subprocess boundaries are replaced; this is not real host/OIDC qualification.
/** @param {import("node:test").TestContext} t @param {Fixture} context @param {string} command @param {Inputs} [options] */
export async function invoke(
  t,
  context,
  command,
  {
    data = metadata(),
    commitRecord,
    draft,
    releasePages,
    releaseStatus = 200,
    status = 200,
    args = [],
    environment = {},
    published,
    publishedStatus = 200,
  } = {},
) {
  const { repository: repo, name: packageName } = context;
  const argv = process.argv;
  const exitCode = process.exitCode;
  const env = {
    PATH: gnuTarPath(),
    GITHUB_REPOSITORY: repo,
    GITHUB_OUTPUT: context.output,
    GH_TOKEN: undefined,
    GITHUB_ACTIONS: undefined,
    GITHUB_REF: undefined,
    GITHUB_WORKFLOW_REF: undefined,
    GITHUB_SHA: undefined,
    GITHUB_STEP_SUMMARY: undefined,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
    ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
    GITHUB_RUN_ID: undefined,
    GITHUB_RUN_ATTEMPT: undefined,
    NPM_BOOTSTRAP_TOKEN: undefined,
    NODE_AUTH_TOKEN: undefined,
    NPM_TOKEN: undefined,
    RELEASE_TAG_TOKEN: undefined,
    RUNNER_ENVIRONMENT: undefined,
    AWS_SECRET_ACCESS_KEY: undefined,
    PI_OFFICIAL_INSTALLER_CACHE: undefined,
    PI_OFFICIAL_INSTALLER_SHA256: undefined,
    ...environment,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  /** @type {string[]} */
  const requests = [];
  /** @type {string[]} */
  const errors = [];
  const official = officialHost();
  const drafts = draftReleases();
  function draftReleases() {
    return draft && data && typeof data === "object"
      ? [{ ...draft, tag_name: `v${data["dist-tags"].latest}` }]
      : [];
  }
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string|URL} */ url) => {
    requests.push(String(url));
    if (String(url) === `https://registry.npmjs.org/${encodeURIComponent(packageName)}`) {
      return Response.json(typeof data === "function" ? data() : data, {
        status: typeof status === "function" ? status() : status,
      });
    }
    if (
      String(url) ===
      `https://registry.npmjs.org/${encodeURIComponent(packageName)}/${context.version}`
    ) {
      return Response.json(typeof published === "function" ? published() : published, {
        status: typeof publishedStatus === "function" ? publishedStatus() : publishedStatus,
      });
    }
    const response = official(String(url));
    if (response) {
      return response;
    }
    if (String(url) === "https://api.github.com/repos/fitchmultz/pi/commits/main") {
      return Response.json({ sha: forkRef });
    }
    if (
      String(url).startsWith(`https://api.github.com/repos/${repo}/releases?per_page=100&page=`)
    ) {
      const page = Number(new URL(url).searchParams.get("page"));
      return Response.json(releasePages?.[page - 1] ?? drafts, { status: releaseStatus });
    }
    const versionRef = context.bumpRef ?? context.ref;
    if (String(url) === `https://api.github.com/repos/${repo}/commits/${versionRef}`) {
      return Response.json(
        commitRecord ?? {
          sha: versionRef,
          author: { login: "pi-durable[bot]", type: "Bot" },
          commit: { verification: { verified: true, reason: "valid" } },
        },
      );
    }
    assert.fail(`Unexpected GitHub request: ${String(url)}`);
  });
  /** @type {string[]} */
  const logs = [];
  const log = t.mock.method(console, "log", (/** @type {unknown} */ value) =>
    logs.push(String(value)),
  );
  const error = t.mock.method(console, "error", (/** @type {unknown} */ value) =>
    errors.push(String(value)),
  );
  try {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    process.exitCode = undefined;
    process.argv = [
      process.execPath,
      "npm-release.mjs",
      command,
      "--source",
      context.source,
      ...args,
    ];
    await import(`../../scripts/npm-release.mjs?fixture=${randomUUID()}`);
    const rawOutputs = existsSync(context.output)
      ? readFileSync(context.output, "utf8").trim()
      : "";
    /** @type {Record<string,string>} */
    const outputs = Object.fromEntries(
      (rawOutputs === "" ? [] : rawOutputs.split("\n")).map((line) => {
        const separator = line.indexOf("=");
        assert.ok(separator > 0, `Malformed GITHUB_OUTPUT line: ${line}`);
        return [line.slice(0, separator), line.slice(separator + 1)];
      }),
    );
    return { errors: errors.join("\n"), failed: cliFailed(), requests, outputs, logs };
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
    fetch.mock.restore();
    log.mock.restore();
    error.mock.restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** @param {Awaited<ReturnType<typeof invoke>>} result @param {RegExp} reason */
export const refused = (result, reason) => {
  assert.equal(result.failed, true);
  assert.match(result.errors, reason);
  assert.deepEqual(result.outputs, {});
};

/** @param {Fixture} f */
export function artifact(f) {
  const directory = join(f.root, "artifact");
  mkdirSync(directory);
  /** @type {unknown} */
  const packedJson = JSON.parse(
    exec("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", directory], f.source),
  );
  const packed = packResult(packedJson);
  const tarball = join(directory, packed.filename);
  const fork = join(f.root, "fork-artifact");
  mkdirSync(join(fork, "tarballs"), { recursive: true });
  mkdirSync(join(fork, "install-lock"));
  for (const file of [
    "package.json",
    "package-lock.json",
    "install-lock/package.json",
    "install-lock/package-lock.json",
  ]) {
    writeFileSync(join(fork, file), "{}\n");
  }
  const forkTarball = "tarballs/coding-agent.tgz";
  writeFileSync(join(fork, forkTarball), "fixture fork archive");
  /** @param {string} file */
  const hash = (file) => fileSha256Hex(join(fork, file));
  const forkPackage = {
    name: codingAgent,
    version: "9.8.7",
    file: forkTarball,
    sha256: hash(forkTarball),
    integrity: sha512Sri(join(fork, forkTarball)),
  };
  writeJson(join(fork, "manifest.json"), {
    source: { commit: forkRef, dirty: false },
    packages: [
      {
        name: forkPackage.name,
        version: forkPackage.version,
        tarball: forkPackage.file,
        integrity: forkPackage.integrity,
      },
    ],
  });
  const forkReceipt = {
    ref: forkRef,
    artifactManifestSha256: hash("manifest.json"),
    installFiles: Object.fromEntries(
      [
        "package.json",
        "package-lock.json",
        "install-lock/package.json",
        "install-lock/package-lock.json",
      ].map((file) => [file, hash(file)]),
    ),
    packages: [forkPackage],
  };
  writeJson(join(fork, "receipt.json"), forkReceipt);
  const cohort = { [codingAgent]: "9.8.7" };
  /** @param {string} flavor @param {object} provenance */
  const host = (flavor, provenance) => {
    const identity = { version: "9.8.7", indexSha256: "a".repeat(64), cliSha256: "b".repeat(64) };
    return {
      flavor,
      ...identity,
      runtimeLockSha256: "c".repeat(64),
      runtimeGraphSha256: "d".repeat(64),
      cohort,
      companions: { typebox: "1.0.0" },
      provenance,
      observation: identity,
    };
  };
  const candidate = {
    repository: f.repository,
    source: f.ref,
    releaseSource: f.ref,
    name: f.name,
    version: f.version,
    filename: packed.filename,
    sha256: fileSha256Hex(tarball),
    integrity: packed.integrity,
    notes: "Fix copying a selected message.",
    hosts: {
      official: host("official", { version: "9.8.7", cohort }),
      fork: host("fork", forkReceipt),
    },
  };
  return { directory, tarball, candidate, fork };
}
