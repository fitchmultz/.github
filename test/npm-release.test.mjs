import assert from "node:assert/strict";
import fleet from "../fleet.json" with { type: "json" };
import childProcess, { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  codingAgent,
  isolatedEnvironment,
  writeJson,
  readObject,
  readRecord,
  string,
} from "../scripts/common.mjs";
import { officialHost } from "./fixtures/official-host.mjs";

import { packResult } from "../scripts/npm-package.mjs";
import { releaseMarker, sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  deterministicTgz,
  packedManifest,
  releaseNotes,
} from "../scripts/npm-release-evidence.mjs";
const cliPath = fileURLToPath(new URL("../scripts/npm-release.mjs", import.meta.url));
const gnuTarDir =
  process.platform === "darwin" && existsSync("/opt/homebrew/opt/gnu-tar/libexec/gnubin/tar")
    ? "/opt/homebrew/opt/gnu-tar/libexec/gnubin"
    : undefined;
/** @param {string} [current] */
const gnuTarPath = (current = process.env.PATH ?? "") =>
  gnuTarDir === undefined ? current : `${gnuTarDir}${delimiter}${current}`;
const repository = "fitchmultz/pi-oracle";
const name = "pi-oracle";
const repositoryUrl = `git+https://github.com/${repository}.git`;
const forkRef = "b".repeat(40);

/** @param {string} path */
const fileSha256Hex = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
/** @param {string} path */
const digestSha256 = (path) => `sha256:${fileSha256Hex(path)}`;
/** @param {string} path */
const sha512Sri = (path) =>
  `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;

/** @param {import("node:test").TestContext} t */
function virtualClock(t) {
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
function assertIsolatedTarEnv(env) {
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
function exec(command, args, cwd) {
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
function fixture(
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
function versionCommit(f) {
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
function metadata(latest = "4.0.0") {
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
async function invoke(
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
    await import(`../scripts/npm-release.mjs?fixture=${randomUUID()}`);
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
const refused = (result, reason) => {
  assert.equal(result.failed, true);
  assert.match(result.errors, reason);
  assert.deepEqual(result.outputs, {});
};

await test("an already-published version is a read-only no-op, even with unversioned notes", async (t) => {
  const f = fixture(t, "4.0.0", "## Unreleased\n\nChanges that still need a version bump.\n");
  const result = await invoke(t, f, "plan");
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, { release: "false", source: f.ref, version: "4.0.0" });
  assert.deepEqual(result.requests, [
    `https://registry.npmjs.org/${name}`,
    `https://api.github.com/repos/${repository}/releases?per_page=100&page=1`,
  ]);
  assert.equal(existsSync(join(f.source, "published")), false);
  assert.equal(exec("git", ["status", "--porcelain"], f.source), "");
});

await test("a merged automatic version PR becomes a candidate with its original source", async (t) => {
  const f = versionCommit(fixture(t));
  const result = await invoke(t, f, "plan", { args: ["--source-ref", f.ref] });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, {
    release: "true",
    source: f.ref,
    version: "4.0.1",
    "release-source": f.trigger,
    "official-version": "9.8.7",
    "fork-ref": forkRef,
  });
  assert.equal(result.requests.filter((url) => url.endsWith("/latest")).length, 1);
  assert.equal(
    result.requests.filter(
      (url) => url === "https://api.github.com/repos/fitchmultz/pi/commits/main",
    ).length,
    1,
  );
  assert.equal(existsSync(join(f.source, "published")), false);
});

await test("a later main commit cannot take over an unpublished automatic version, but a new Bot version merge can replace it", async (t) => {
  const f = versionCommit(fixture(t));
  f.bumpRef = f.ref;
  writeFileSync(join(f.source, "later-change.txt"), "A later source change\n");
  exec("git", ["add", "later-change.txt"], f.source);
  exec("git", ["commit", "--quiet", "-m", "Later main change"], f.source);
  f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
  const result = await invoke(t, f, "plan", { args: ["--source-ref", f.ref] });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, { release: "false", source: f.ref, version: "4.0.1" });
  writeFileSync(f.output, "");
  const draft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${f.ref} sha512-saved-candidate -->`,
  };
  const recovery = await invoke(t, f, "plan", {
    releasePages: [[draft]],
    args: ["--source-ref", f.ref],
  });
  assert.equal(recovery.failed, false, recovery.errors);
  assert.deepEqual(recovery.outputs, { release: "false", source: f.ref, version: "4.0.1" });
  const failed = f.bumpRef;
  exec("git", ["tag", "-a", "v4.0.1", failed, "-m", "Original candidate"], f.source);
  const originalTag = exec("git", ["rev-parse", "refs/tags/v4.0.1"], f.source);
  const fixed = f.ref;
  const manifest = readObject(join(f.source, "package.json"));
  manifest.version = "4.0.2";
  writeJson(join(f.source, "package.json"), manifest);
  const changelog = join(f.source, "CHANGELOG.md");
  writeFileSync(
    changelog,
    `## 4.0.2\n\nSupersedes unpublished 4.0.1 and includes the corrective source.\n\n${readFileSync(changelog, "utf8")}`,
  );
  exec("git", ["add", "."], f.source);
  exec(
    "git",
    [
      "commit",
      "--quiet",
      "-m",
      "chore(release): 4.0.2",
      "-m",
      `<!-- pi-npm-source: ${fixed} -->`,
      "-m",
      `<!-- pi-npm-supersedes: 4.0.1 ${failed} -->`,
    ],
    f.source,
  );
  f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
  f.bumpRef = f.ref;
  f.trigger = fixed;
  f.version = "4.0.2";
  writeFileSync(f.output, "");
  const originalDraft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${failed} sha512-saved-candidate -->`,
    assets: [{ id: 27, name: "original.tgz", digest: "sha256:original" }],
  };
  const replacement = await invoke(t, f, "plan", {
    releasePages: [[originalDraft]],
    args: ["--source-ref", f.ref],
  });
  assert.equal(replacement.failed, false, replacement.errors);
  assert.deepEqual(replacement.outputs, {
    release: "true",
    source: f.ref,
    version: "4.0.2",
    "release-source": fixed,
    "official-version": "9.8.7",
    "fork-ref": forkRef,
  });
  assert.equal(exec("git", ["rev-parse", "refs/tags/v4.0.1"], f.source), originalTag);
  assert.equal(exec("git", ["merge-base", failed, f.ref], f.source), failed);
});

await test("an automatic version's exact reviewed commit can resume its saved draft", async (t) => {
  const f = versionCommit(fixture(t));
  const data = metadata("4.0.1");
  readRecord(data.versions["4.0.1"]).dist = { integrity: "sha512-saved-candidate" };
  const draft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${f.ref} sha512-saved-candidate -->`,
  };
  const result = await invoke(t, f, "plan", {
    data,
    releasePages: [[draft]],
    args: ["--source-ref", f.ref],
  });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, {
    release: "true",
    source: f.ref,
    version: "4.0.1",
    "release-source": f.trigger,
    "official-version": "9.8.7",
    "fork-ref": forkRef,
  });
});

await test("manual changes do not authorize release and verification requires the planned release source", async (t) => {
  const f = fixture(t);
  const result = await invoke(t, f, "plan");
  assert.equal(result.failed, false, result.errors);
  assert.equal(result.outputs.release, "false");
  rmSync(f.output);
  refused(
    await invoke(t, f, "verify", { args: ["--artifact", f.root, "--source-ref", f.ref] }),
    /requires exact --release-source/,
  );
});

await test("only this automation's exact-commit draft is resumed after npm publication succeeds", async (t) => {
  for (const kind of /** @type {const} */ ([
    "matching",
    "later-page",
    "other-source",
    "unrecognized",
    "finished",
    "forbidden",
  ])) {
    const f = versionCommit(fixture(t));
    const data = metadata("4.0.1");
    readRecord(data.versions["4.0.1"]).dist = { integrity: "sha512-published-candidate" };
    const draft = {
      draft: kind !== "finished",
      body:
        kind === "unrecognized"
          ? "A maintainer's unrelated draft."
          : `<!-- pi-npm-release: ${kind === "other-source" ? "a".repeat(40) : f.ref} sha512-published-candidate -->`,
    };
    const releasePages =
      kind === "later-page"
        ? [
            Array.from({ length: 100 }, (_, index) => ({
              tag_name: `v3.0.${index}`,
              draft: false,
            })),
            [{ ...draft, tag_name: "v4.0.1" }],
          ]
        : undefined;
    const result = await invoke(t, f, "plan", {
      data,
      draft,
      releasePages,
      releaseStatus: kind === "forbidden" ? 403 : 200,
    });
    if (kind === "forbidden") {
      refused(result, /GitHub releases.*HTTP 403/);
    } else {
      assert.equal(result.failed, false, result.errors);
      assert.equal(result.outputs.release, String(kind === "matching" || kind === "later-page"));
      if (kind === "later-page") {
        assert.ok(
          result.requests.includes(
            `https://api.github.com/repos/${repository}/releases?per_page=100&page=2`,
          ),
        );
      }
    }
  }
});

await test("foreign npm ownership, source identity changes and registry failures never become release candidates", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const kind of /** @type {const} */ (["maintainer", "repository", "unavailable"])) {
    const f = fixture(t);
    const data = metadata();
    if (kind === "maintainer") {
      data.maintainers = [{ name: "someone-else" }];
    }
    if (kind === "repository") {
      readRecord(data.versions["4.0.0"]?.repository).url =
        "git+https://github.com/other/pi-oracle.git";
    }
    const result = await invoke(t, f, "plan", { data, status: kind === "unavailable" ? 503 : 200 });
    refused(
      result,
      { maintainer: /not maintained/, repository: /repository identity/, unavailable: /HTTP 503/ }[
        kind
      ],
    );
  }
});

await test("a marker without a GitHub-verified Bot version-only commit cannot authorize publication", async (t) => {
  for (const makeRecord of [
    (/** @type {string} */ sha) => ({
      sha,
      author: { type: "User" },
      commit: { verification: { verified: true } },
    }),
    (/** @type {string} */ sha) => ({
      sha,
      author: { type: "Bot" },
      commit: { verification: { verified: false } },
    }),
    () => ({
      sha: "a".repeat(40),
      author: { type: "Bot" },
      commit: { verification: { verified: true } },
    }),
  ]) {
    const f = versionCommit(fixture(t));
    const result = await invoke(t, f, "plan", { commitRecord: makeRecord(f.ref) });
    assert.equal(result.failed, false, result.errors);
    assert.equal(result.outputs.release, "false");
  }
  const tampered = versionCommit(fixture(t));
  writeFileSync(join(tampered.source, "tampered.js"), "export const extra = 1;\n");
  exec("git", ["add", "tampered.js"], tampered.source);
  exec("git", ["commit", "--amend", "--no-edit", "--quiet"], tampered.source);
  tampered.ref = exec("git", ["rev-parse", "HEAD"], tampered.source);
  const tamperedResult = await invoke(t, tampered, "plan");
  assert.equal(tamperedResult.failed, false, tamperedResult.errors);
  assert.equal(tamperedResult.outputs.release, "false");
});

await test("downgrades and prereleases cannot move the automated latest channel", async (t) => {
  for (const [version, latest, reason] of /** @type {const} */ ([
    ["4.0.0", "4.0.1", /move latest backwards/],
    ["4.1.0-beta.1", "4.0.0", /stable x.y.z/],
  ])) {
    const f = versionCommit(fixture(t, version));
    refused(await invoke(t, f, "plan", { data: metadata(latest) }), reason);
  }
});

await test("missing, empty or duplicate versioned release notes block a new release", async (t) => {
  for (const changelog of [
    "## Unreleased\n\nPending changes.\n",
    "## 4.0.1\n\n## 4.0.0\n\nOlder.\n",
    "## 4.0.1\n\nOne.\n\n## [4.0.1]\n\nTwo.\n",
  ]) {
    const f = versionCommit(fixture(t, "4.0.1", changelog));
    refused(await invoke(t, f, "plan"), /versioned section|notes are empty/);
  }
});

await test("publication rejects local execution and unexpected OIDC callers before artifact access", async (t) => {
  for (const [environment, reason] of /** @type {const} */ ([
    [{}, /only runs in GitHub Actions/],
    [{ GITHUB_ACTIONS: "true", GITHUB_REF: "refs/heads/feature" }, /only runs from main/],
    [
      {
        GITHUB_ACTIONS: "true",
        GITHUB_REF: "refs/heads/main",
        GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main`,
      },
      /Unexpected trusted publisher caller/,
    ],
  ])) {
    const f = fixture(t);
    const result = await invoke(t, f, "publish", {
      environment,
      args: ["--artifact", "/does-not-exist", "--source-ref", f.ref],
    });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
  }
});

await test("publication requires exact frozen host identities before artifact access", async (t) => {
  const environment = {
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/npm-release.yml@refs/heads/main`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
  };
  for (const [args, reason] of /** @type {const} */ ([
    [["--fork-ref", forkRef], /publish requires exact --official-version/],
    [["--official-version", "9.8.7"], /publish requires exact --fork-ref/],
    [["--official-version", "", "--fork-ref", ""], /publish requires exact --official-version/],
    [
      ["--official-version", "latest", "--fork-ref", forkRef],
      /publish requires exact --official-version/,
    ],
    [["--official-version", "9.8.7", "--fork-ref", "main"], /publish requires exact --fork-ref/],
  ])) {
    const f = fixture(t);
    const result = await invoke(t, f, "publish", {
      environment,
      args: [
        "--artifact",
        "/does-not-exist",
        "--fork",
        "/does-not-exist",
        "--source-ref",
        f.ref,
        "--release-source",
        f.ref,
        "--qualification",
        "/does-not-exist",
        ...args,
      ],
    });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
  }
});

await test("package-specific release qualifications cannot be bypassed by the shared publisher", async (t) => {
  const qualified = fleet.filter((item) => item.releaseQualification === true);
  assert.ok(
    qualified.length > 0,
    "Expected at least one releaseQualification channel in fleet.json",
  );
  for (const item of qualified) {
    const repo = `fitchmultz/${item.repo}`;
    const packageName = string(item.npmPackage);
    const f = fixture(t, "1.0.0", undefined, repo, packageName);
    const environment = {
      GITHUB_ACTIONS: "true",
      GITHUB_REF: "refs/heads/main",
      GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/npm-release.yml@refs/heads/main`,
    };
    const result = await invoke(t, f, "publish", { environment });
    refused(result, /requires its package-specific exact-candidate release qualification/);
    assert.deepEqual(result.requests, []);
  }
});

/** @param {Fixture} f */
function artifact(f) {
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

await test("downloaded artifact checksum, commit and manifest mismatches fail before credentials or publication", async (t) => {
  for (const kind of /** @type {const} */ (["bytes", "commit", "version"])) {
    const f = fixture(t);
    const { directory, tarball, candidate } = artifact(f);
    // This transport receipt is never accepted as qualification proof.
    // Each corruption must fail at its own earlier transport/identity guard.
    if (kind === "bytes") {
      appendFileSync(tarball, "corruption");
    }
    if (kind === "commit") {
      candidate.source = "a".repeat(40);
    }
    if (kind === "version") {
      candidate.version = "4.0.2";
    }
    writeJson(join(directory, "release.json"), candidate);
    writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
    const result = await invoke(t, f, "verify", {
      args: ["--artifact", directory, "--source-ref", f.ref, "--release-source", f.ref],
    });
    refused(
      result,
      {
        bytes: /checksum changed/,
        commit: /different source commit/,
        version: /4\.0\.1.*4\.0\.2/s,
      }[kind],
    );
    assert.deepEqual(result.requests, []);
  }
});

await test("published scoped channels reject a missing registry release", async (t) => {
  for (const [repo, version] of /** @type {const} */ ([
    ["pi-subagents", "0.44.4"],
    ["pi-mcp-adapter", "4.1.1"],
    ["pi-apply-edits", "1.1.35"],
  ])) {
    const f = versionCommit(
      fixture(t, version, undefined, `fitchmultz/${repo}`, `@fitchmultz/${repo}`),
    );
    const result = await invoke(t, f, "plan", {
      status: 404,
      data: null,
      args: ["--source-ref", f.ref],
    });
    refused(result, /HTTP 404/);
    assert.equal(existsSync(join(f.source, "published")), false);
    assert.equal(exec("git", ["status", "--porcelain"], f.source), "");
  }
});

/** @param {import("node:test").TestContext} t */
function bootstrapChannel(t) {
  const channel = {
    repo: "pi-unpublished",
    kind: "extension",
    npmPackage: "@fitchmultz/pi-unpublished",
    npmRelease: "automatic",
    npmBootstrap: true,
    releaseQualification: true,
  };
  fleet.push(channel);
  t.after(() => {
    assert.equal(fleet.pop(), channel);
  });
}

await test("first-publication absence never relaxes namespace, registry, merged-source or notes guards", async (t) => {
  bootstrapChannel(t);
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const kind of /** @type {const} */ ([
    "unscoped",
    "namespace",
    "repository",
    "private",
    "prerelease",
    "direct",
    "notes",
    401,
    403,
    429,
    503,
  ])) {
    const repo = kind === "unscoped" ? repository : "fitchmultz/pi-unpublished";
    const scopedName =
      kind === "namespace" ? "@someone-else/pi-unpublished" : "@fitchmultz/pi-unpublished";
    const packageName = kind === "unscoped" ? name : scopedName;
    let f = fixture(
      t,
      kind === "prerelease" ? "4.1.1-beta.1" : "4.1.1",
      kind === "notes" ? "## Unreleased\n\nPending.\n" : undefined,
      repo,
      packageName,
    );
    if (kind === "repository" || kind === "private") {
      const manifest = readObject(join(f.source, "package.json"));
      if (kind === "private") {
        manifest.private = true;
      } else {
        readRecord(manifest.repository).url = "git+https://github.com/other/pi-unpublished.git";
      }
      writeJson(join(f.source, "package.json"), manifest);
      exec("git", ["add", "."], f.source);
      exec("git", ["commit", "--quiet", "-m", "Invalid identity"], f.source);
      f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
    }
    f = versionCommit(f);
    const result = await invoke(t, f, "plan", {
      status: typeof kind === "number" ? kind : 404,
      data: null,
      commitRecord:
        kind === "direct"
          ? { sha: f.ref, author: { type: "User" }, commit: { verification: { verified: false } } }
          : undefined,
    });
    const reasons = {
      unscoped: /HTTP 404/,
      namespace: /Package name differs/,
      repository: /repository identity/,
      private: /Private packages/,
      prerelease: /stable x.y.z/,
      notes: /versioned section/,
    };
    if (kind === "direct") {
      assert.equal(result.failed, false, result.errors);
      assert.equal(result.outputs.release, "false");
    } else {
      refused(result, typeof kind === "number" ? new RegExp(`HTTP ${kind}`) : reasons[kind]);
    }
  }
});

/** @param {import("node:test").TestContext} t */
function publicationFixture(t, existing = false) {
  if (!existing) {
    bootstrapChannel(t);
  }
  const f = versionCommit(
    existing
      ? fixture(t)
      : fixture(t, "4.1.1", undefined, "fitchmultz/pi-unpublished", "@fitchmultz/pi-unpublished"),
  );
  const { directory, candidate, fork } = artifact(f);

  // This transport receipt exercises publish admission, not real host qualification or registry/OIDC success.
  writeJson(join(directory, "release.json"), candidate);
  writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
  const environment = {
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_WORKFLOW_REF: `${f.repository}/.github/workflows/npm-release.yml@refs/heads/main`,
    GITHUB_SHA: f.ref,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    RUNNER_ENVIRONMENT: "github-hosted",
    GH_TOKEN: "github-fixture",
    RELEASE_TAG_TOKEN: "tag-fixture",
    AWS_SECRET_ACCESS_KEY: "ambient-fixture",
  };
  const args = [
    "--artifact",
    directory,
    "--fork",
    fork,
    "--source-ref",
    f.ref,
    "--release-source",
    f.ref,
    "--official-version",
    "9.8.7",
    "--fork-ref",
    forkRef,
  ];
  const qualification = join(f.root, "qualification-fixture.json");
  writeJson(qualification, {
    schema: 1,
    head: f.ref,
    run_id: environment.GITHUB_RUN_ID,
    run_attempt: environment.GITHUB_RUN_ATTEMPT,
    sha256: candidate.sha256,
    release_sha256: fileSha256Hex(join(directory, "release.json")),
  });
  const published = {
    name: f.name,
    version: f.version,
    repository: { url: `git+https://github.com/${f.repository}.git` },
    dist: { integrity: candidate.integrity },
  };
  /** @returns {Metadata} */
  const packument = (latest = f.version) => ({
    name: f.name,
    maintainers: [{ name: "fitchmultz" }],
    "dist-tags": { latest },
    versions: { [latest]: { ...published, version: latest } },
  });
  return {
    ...f,
    directory,
    candidate,
    fork,
    environment,
    args,
    qualification,
    published,
    metadata: packument,
  };
}

await test("release commands remove their temporary roots on isolated profile setup failure", async (t) => {
  const f = publicationFixture(t, true);
  const allocate = fs.mkdtempSync;
  const mock = t.mock.method(fs, "mkdtempSync", () => {
    const path = allocate(join(f.root, "isolated-"));
    writeFileSync(join(path, "home"), "blocks profile creation");
    return path;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const command of ["select", "prepare", "publish"]) {
    const result = await invoke(t, f, command, {
      environment: f.environment,
      args: [...f.args, "--output", join(f.root, "candidate"), "--qualification", f.qualification],
    });
    refused(result, /ENOTDIR/);
    assert.equal(existsSync(string(mock.mock.calls.at(-1)?.result)), false, command);
  }
});

/** @param {import("node:test").TestContext} t @param {ReturnType<typeof publicationFixture>} f @param {object[][]} pages @param {Record<string, string>} receipts */
function selectBoundary(t, f, pages, receipts) {
  /** @type {string[]} */
  const downloads = [];
  const nativeSpawnSync = childProcess.spawnSync;
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
    ) => {
      if (command === "tar") {
        assertIsolatedTarEnv(options.env);
      }
      if (command !== "gh") {
        return nativeSpawnSync(command, args, options);
      }
      assert.equal(options.timeout, args[0] === "api" ? 60_000 : 180_000);
      if (args[0] === "api") {
        return { status: 0, stdout: JSON.stringify(pages), stderr: "" };
      }
      assert.deepEqual(args.slice(0, 3), ["release", "download", `v${f.version}`]);
      const file = string(args[args.indexOf("--pattern") + 1]);
      const destination = string(args[args.indexOf("--dir") + 1]);
      downloads.push(file);
      copyFileSync(receipts[file] ?? join(f.directory, file), join(destination, file));
      return { status: 0, stdout: "", stderr: "" };
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return downloads;
}

await test("an unfinished published draft recovers only its original release bytes", async (t) => {
  for (const mode of /** @type {const} */ ([
    "matching",
    "changed-digest",
    "corrupt-integrity",
    "missing-tarball",
    "tampered-tarball",
    "legacy",
  ])) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, true);
      const receiptName = "verification-123-1.json";
      const receiptPath = join(f.directory, "release.json");
      const tarball = join(f.directory, f.candidate.filename);
      if (mode === "legacy") {
        const saved = readObject(receiptPath);
        delete saved.releaseSource;
        for (const host of Object.values(readRecord(saved.hosts))) {
          delete readRecord(host).observation;
        }
        writeJson(receiptPath, saved);
      }
      const release = {
        tag_name: `v${f.version}`,
        draft: true,
        body: `<!-- pi-npm-release: ${f.ref} ${f.candidate.integrity} -->`,
        assets: [
          {
            id: 1,
            name: receiptName,
            digest: mode === "changed-digest" ? "sha256:invalid" : digestSha256(receiptPath),
          },
        ],
      };
      if (mode !== "missing-tarball") {
        release.assets.push({ id: 2, name: f.candidate.filename, digest: digestSha256(tarball) });
      }
      if (mode === "tampered-tarball") {
        appendFileSync(tarball, "changed after upload");
      }
      /** @type {Record<string, string>} */
      const receipts = { [receiptName]: receiptPath };
      const downloadOrder = [receiptName, f.candidate.filename];
      if (mode === "corrupt-integrity") {
        const asset = "verification-122-1.json";
        const path = join(f.directory, asset);
        writeJson(path, { ...f.candidate, integrity: 42 });
        release.assets.unshift({ id: 3, name: asset, digest: digestSha256(path) });
        receipts[asset] = path;
        downloadOrder.unshift(asset);
      }
      const downloads = selectBoundary(subtest, f, [[release]], receipts);
      const selected = join(f.root, "selected");
      const result = await invoke(subtest, f, "select", {
        args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
        environment: f.environment,
        data: f.metadata(),
      });
      if (mode === "changed-digest" || mode === "missing-tarball" || mode === "tampered-tarball") {
        refused(
          result,
          {
            "changed-digest": /receipt checksum differs from GitHub/,
            "missing-tarball": /candidate tarball is missing/,
            "tampered-tarball": /tarball checksum differs from GitHub/,
          }[mode],
        );
        assert.equal(existsSync(selected), false);
        assert.deepEqual(downloads, mode === "tampered-tarball" ? downloadOrder : [receiptName]);
      } else {
        assert.equal(result.failed, false, result.errors);
        assert.deepEqual(downloads, downloadOrder);
        assert.deepEqual(result.outputs, {
          recovered: "true",
          sha256: fileSha256Hex(tarball),
          "receipt-sha256": fileSha256Hex(receiptPath),
        });
        const files = [f.candidate.filename, "release-notes.md", "release.json"];
        assert.deepEqual(readdirSync(selected).sort(), files.toSorted());
        for (const file of files) {
          assert.deepEqual(
            readFileSync(join(selected, file)),
            readFileSync(join(f.directory, file)),
          );
        }
      }
    });
  }
});

/** @typedef {{guard?:string,bootstrap?:boolean,recovery?:boolean,qualificationJobs?:(attempt:number)=>object[],qualificationPages?:(attempt:number)=>object[],existingRefResponse?:object[],tagObjects?:Record<string,object>,createdTagSha?:string,releaseListOverride?:object[][],environmentPolicy?:object,branchPoliciesResponse?:object,expectedBootstrapToken?:string}} BoundaryOptions */
/** @param {import("node:test").TestContext} t @param {ReturnType<typeof publicationFixture>} f @param {BoundaryOptions} [options] */
function publicationBoundary(
  t,
  f,
  {
    guard,
    bootstrap = false,
    recovery = false,
    qualificationJobs,
    qualificationPages,
    existingRefResponse,
    tagObjects = {},
    createdTagSha = "c".repeat(40),
    releaseListOverride,
    environmentPolicy,
    branchPoliciesResponse,
    expectedBootstrapToken = "bootstrap-fixture",
  } = {},
) {
  /** @type {{command:string,args:string[],cwd:string,input:unknown,timeout:number|undefined,uploadSha256?:string}[]} */
  const calls = [];
  let published = recovery;
  const nativeSpawnSync = childProcess.spawnSync;
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
    ) => {
      if (command === "tar") {
        assertIsolatedTarEnv(options.env);
      }
      if (command !== "gh" && command !== "npm") {
        return nativeSpawnSync(command, args, options);
      }
      assert.ok(typeof options.cwd === "string" && options.env);
      calls.push({
        command,
        args,
        cwd: options.cwd,
        input: options.input,
        timeout: options.timeout,
        ...(command === "gh" && args[0] === "release" && args[1] === "upload"
          ? { uploadSha256: fileSha256Hex(string(args[3])) }
          : {}),
      });
      assert.equal(
        options.env.NPM_BOOTSTRAP_TOKEN,
        undefined,
        "bootstrap parent variable must never be inherited",
      );
      assert.equal(options.env.NPM_TOKEN, undefined, "ambient credentials must never be inherited");
      assert.equal(options.env.RELEASE_TAG_TOKEN, undefined);
      assert.equal(options.env.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(readFileSync(string(options.env.npm_config_globalconfig), "utf8"), "");
      let value;
      if (command === "npm") {
        const config = readFileSync(string(options.env.npm_config_userconfig), "utf8");
        assert.equal(options.env.GH_TOKEN, undefined);
        assert.equal(options.env.NODE_AUTH_TOKEN, bootstrap ? expectedBootstrapToken : undefined);
        assert.equal(
          config,
          bootstrap ? "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n" : "",
        );
        if (bootstrap) {
          assert.equal(statSync(string(options.env.npm_config_userconfig)).mode & 0o777, 0o600);
        }
        assert.equal(args.join(" ").includes(expectedBootstrapToken), false);
        if (args[0] === "whoami") {
          assert.equal(
            options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
            undefined,
            "OIDC vars must not reach npm whoami",
          );
          assert.equal(
            options.env.ACTIONS_ID_TOKEN_REQUEST_URL,
            undefined,
            "OIDC vars must not reach npm whoami",
          );
          assert.equal(
            options.env.RUNNER_ENVIRONMENT,
            undefined,
            "runner context is only needed by final publish",
          );
          assert.deepEqual(args, ["whoami", "--registry=https://registry.npmjs.org/"]);
          value = guard === "account" ? "other-user\n" : "fitchmultz\n";
        } else {
          assert.equal(options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, "fixture");
          assert.equal(options.env.ACTIONS_ID_TOKEN_REQUEST_URL, "https://example.invalid/oidc");
          assert.equal(options.env.RUNNER_ENVIRONMENT, "github-hosted");
          assert.deepEqual(args, [
            "publish",
            join(f.directory, f.candidate.filename),
            "--ignore-scripts",
            "--registry=https://registry.npmjs.org/",
            "--access=public",
            "--tag=latest",
            "--provenance",
          ]);
          published = true;
          value = "";
        }
      } else {
        assert.equal(
          options.env.NODE_AUTH_TOKEN,
          undefined,
          "GitHub subprocess must never receive npm credentials",
        );
        assert.equal(
          options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
          undefined,
          "GitHub subprocess must never receive OIDC credentials",
        );
        assert.equal(
          options.env.ACTIONS_ID_TOKEN_REQUEST_URL,
          undefined,
          "GitHub subprocess must never receive OIDC credentials",
        );
        assert.equal(
          options.env.RUNNER_ENVIRONMENT,
          undefined,
          "runner context must not reach GitHub subprocesses",
        );
        assert.equal(options.timeout, args[0] === "api" ? 60_000 : 180_000);

        assert.equal(readFileSync(string(options.env.npm_config_userconfig), "utf8"), "");
        const path = string(args[1]).replace(`repos/${f.repository}/`, "");
        assert.equal(options.env.GH_TOKEN, path === "git/refs" ? "tag-fixture" : "github-fixture");
        value = githubResponse(path, args);
        /** @param {string} pathName @param {string[]} commandArgs */
        function githubResponse(pathName, commandArgs) {
          if (/^(?:environments|actions)\//.test(pathName)) {
            return gates(pathName);
          }
          if (
            pathName.startsWith("git/tags/") &&
            pathName.slice("git/tags/".length) in tagObjects
          ) {
            return tagObjects[pathName.slice("git/tags/".length)];
          }
          switch (pathName) {
            case `compare/${f.ref}...main`:
              return { status: guard === "main" ? "diverged" : "ahead" };
            case "releases?per_page=100":
              if (releaseListOverride !== undefined) {
                return releaseListOverride;
              }
              return recovery || guard === "release"
                ? [
                    [
                      {
                        tag_name: `v${f.version}`,
                        draft: true,
                        prerelease: false,
                        assets: [],
                        body:
                          guard === "release"
                            ? "Unrelated"
                            : `<!-- pi-npm-release: ${f.ref} ${f.candidate.integrity} -->`,
                      },
                    ],
                  ]
                : [[]];
            case `git/matching-refs/tags/v${f.version}?per_page=100`:
              if (existingRefResponse !== undefined) {
                return existingRefResponse;
              }
              return guard === "tag" || recovery
                ? [
                    {
                      ref: `refs/tags/v${f.version}`,
                      object: { type: "commit", sha: guard === "tag" ? "a".repeat(40) : f.ref },
                    },
                  ]
                : [];
            case "git/tags":
              return { sha: createdTagSha };
            case "git/refs":
              return {};
            case "releases":
              return { tag_name: `v${f.version}`, draft: true, prerelease: false, assets: [] };
            default:
              assert.equal(commandArgs[0], "release");
              return "";
          }
        }
        /** @param {string} endpoint */
        function gates(endpoint) {
          if (endpoint === "environments/npm") {
            return {
              deployment_branch_policy: environmentPolicy ?? {
                custom_branch_policies: guard !== "environment",
                protected_branches: false,
              },
            };
          } else if (endpoint === "environments/npm/deployment-branch-policies") {
            return (
              branchPoliciesResponse ?? {
                total_count: 1,
                branch_policies: [{ name: "main", type: "branch" }],
              }
            );
          } else if (endpoint.startsWith("actions/runs/")) {
            const attempt = Number(/\/attempts\/(\d+)\/jobs/.exec(endpoint)?.[1]);
            if (qualificationPages) {
              return qualificationPages(attempt);
            }
            const jobs = qualificationJobs
              ? qualificationJobs(attempt)
              : [
                  {
                    name: "Release qualification",
                    run_id: f.environment.GITHUB_RUN_ID,
                    run_attempt: attempt,
                    head_sha: f.ref,
                    status: "completed",
                    conclusion: "success",
                    runner_id: 77,
                    runner_name: "GitHub Actions 77",
                    started_at: "2026-10-31T13:54:31Z",
                    completed_at: "2026-10-31T13:56:26Z",
                  },
                ];
            return [{ total_count: jobs.length, jobs }];
          }
          throw new Error(`Unexpected gate: ${endpoint}`);
        }
      }
      return {
        status: 0,
        stdout: typeof value === "string" ? value : JSON.stringify(value),
        stderr: "",
      };
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return {
    calls,
    get published() {
      return published;
    },
  };
}

await test("a failed-job rerun can publish only the same qualified candidate and reused successful job", async (t) => {
  for (const mode of /** @type {const} */ ([
    "reused",
    "changed-candidate",
    "changed-job",
    "changed-runner-id",
    "changed-runner-name",
    "missing-runner-identity",
    "null-runner-identity",
  ])) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, true);
      const evidence = join(f.root, "qualification");
      const qualified = await invoke(subtest, f, "qualify", {
        args: [...f.args, "--output", evidence],
        environment: f.environment,
      });
      assert.equal(qualified.failed, false, qualified.errors);
      const receiptPath = join(evidence, "qualification.json");
      const receipt = readObject(receiptPath);
      assert.equal(receipt.sha256, f.candidate.sha256);
      assert.equal(receipt.head, f.ref);
      assert.equal(receipt.run_id, "123");
      assert.equal(receipt.run_attempt, "1");
      if (mode === "changed-candidate") {
        receipt.sha256 = "0".repeat(64);
        writeJson(receiptPath, receipt);
      }
      const started = "2026-10-31T13:54:31Z";
      const completed = "2026-10-31T13:56:26Z";
      /** @param {number} attempt */
      const runnerFields = (attempt) => {
        if (mode === "missing-runner-identity") {
          return {};
        }
        if (mode === "null-runner-identity") {
          return { runner_id: null, runner_name: null };
        }
        return {
          runner_id: mode === "changed-runner-id" && attempt === 3 ? 88 : 77,
          runner_name:
            mode === "changed-runner-name" && attempt === 3
              ? "GitHub Actions 88"
              : "GitHub Actions 77",
        };
      };
      const boundary = publicationBoundary(subtest, f, {
        qualificationJobs: (attempt) => [
          {
            name: "Release qualification",
            run_id: 123,
            run_attempt: attempt,
            head_sha: f.ref,
            status: "completed",
            conclusion: "success",
            ...runnerFields(attempt),
            started_at: mode === "changed-job" && attempt === 3 ? "2026-10-31T16:19:50Z" : started,
            completed_at:
              mode === "changed-job" && attempt === 3 ? "2026-10-31T16:21:00Z" : completed,
          },
        ],
      });
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", receiptPath],
        environment: { ...f.environment, GITHUB_RUN_ATTEMPT: "3" },
        data: () => (boundary.published ? f.metadata() : f.metadata("4.0.0")),
        published: f.published,
      });
      if (mode === "reused") {
        assert.equal(result.failed, false, result.errors);
        assert.equal(
          boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
            .length,
          1,
        );
      } else {
        const expectedError = {
          "changed-candidate": /different tarball/,
          "changed-job": /did not reuse the qualified job/,
          "changed-runner-id": /did not reuse the qualified job/,
          "changed-runner-name": /did not reuse the qualified job/,
          "missing-runner-identity": /no runner identity/,
          "null-runner-identity": /no runner identity/,
        }[mode];
        refused(result, expectedError);
        assert.equal(
          boundary.calls.some(({ command, args }) => command === "npm" && args[0] === "publish"),
          false,
        );
      }
    });
  }
});

await test("bootstrap auth is admitted only after all guards and before any GitHub release writes", async (t) => {
  for (const guard of /** @type {const} */ ([
    "missing-token",
    "environment",
    "main",
    "release",
    "tag",
    "account",
  ])) {
    await t.test(guard, async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f, { guard, bootstrap: true });
      const result = await invoke(subtest, f, "publish", {
        status: 404,
        data: null,
        args: [...f.args, "--qualification", f.qualification],
        environment: {
          ...f.environment,
          ...(guard === "missing-token" ? {} : { NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture" }),
        },
      });
      const reasons = {
        "missing-token": /NPM_BOOTSTRAP_TOKEN/,
        environment: /restrict publication/,
        main: /no longer an ancestor/,
        release: /Existing GitHub release/,
        tag: /different commit/,
        account: /bootstrap.*fitchmultz/i,
      };
      refused(result, reasons[guard]);
      assert.equal(
        boundary.calls.some(
          ({ command, args }) =>
            command === "gh" && (args.includes("POST") || args[0] === "release"),
        ),
        false,
      );
      assert.equal(
        boundary.calls.some(({ command, args }) => command === "npm" && args[0] === "publish"),
        false,
      );
      for (const { cwd } of boundary.calls) {
        assert.equal(existsSync(cwd), false, "private publish root must be cleaned");
      }
    });
  }
});

await test("first-publication npm child alone gets bootstrap auth; a package appearing since plan uses OIDC only", async (t) => {
  for (const mode of ["existing", "bootstrap", "later", "recovery", "foreign", "integrity"]) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, mode === "existing");
      if (mode === "later") {
        const plan = await invoke(subtest, f, "plan", { status: 404, data: null });
        assert.equal(plan.failed, false, plan.errors);
        assert.equal(plan.outputs.release, "true");
        rmSync(f.output);
      }
      const boundary = publicationBoundary(subtest, f, {
        bootstrap: mode === "bootstrap",
        recovery: mode === "recovery",
      });
      const fallback = mode === "later" ? "4.1.0" : f.version;
      const initial = f.metadata(mode === "existing" ? "4.0.0" : fallback);
      if (mode === "foreign") {
        initial.maintainers = [{ name: "someone-else" }];
      }
      if (mode === "integrity") {
        readRecord(initial.versions[f.version]).dist = { integrity: "sha512-other" };
      }
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: {
          ...f.environment,
          NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture",
          NODE_AUTH_TOKEN: "ambient-untrusted",
          NPM_TOKEN: "ambient-untrusted",
        },
        status: () => (mode === "bootstrap" && !boundary.published ? 404 : 200),
        data: () => (boundary.published ? f.metadata() : initial),
        published: f.published,
      });
      if (mode === "foreign" || mode === "integrity") {
        refused(result, mode === "foreign" ? /not maintained/ : /different bytes/);
        assert.equal(
          boundary.calls.some(
            ({ command, args }) =>
              command === "gh" && (args.includes("POST") || args[0] === "release"),
          ),
          false,
        );
      } else {
        assert.equal(result.failed, false, result.errors);
        assert.equal(
          boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "whoami")
            .length,
          mode === "bootstrap" ? 1 : 0,
        );
        assert.equal(
          boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
            .length,
          mode === "recovery" ? 0 : 1,
        );
        assert.ok(
          boundary.calls.some(
            ({ command, args }) => command === "gh" && args.includes("--draft=false"),
          ),
        );
      }
      assert.equal(
        existsSync(join(f.source, "published")),
        false,
        "lifecycle hooks remain disabled",
      );
      for (const { cwd } of boundary.calls) {
        assert.equal(existsSync(cwd), false);
      }
    });
  }
});

await test("successful publication and exact-source recovery wait for several-minute registry propagation without republishing", async (t) => {
  for (const mode of ["bootstrap", "existing", "recovery", "metadata-only"]) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, mode !== "bootstrap");
      const boundary = publicationBoundary(subtest, f, {
        bootstrap: mode === "bootstrap",
        recovery: mode === "recovery",
      });
      virtualClock(subtest);
      const initial = f.metadata(mode === "recovery" ? f.version : "4.0.0");
      let packageRequests = 0;
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture" },
        published: f.published,
        publishedStatus: () => (mode !== "metadata-only" && Date.now() < 370_000 ? 404 : 200),
        status: () =>
          mode === "bootstrap" && (!boundary.published || Date.now() < 380_000) ? 404 : 200,
        data: () => {
          const elapsed = Date.now();
          if (++packageRequests === 1) {
            return initial;
          }
          if (elapsed < 380_000) {
            return f.metadata("4.0.0");
          }
          if (elapsed < 390_000) {
            return { ...f.metadata("4.0.0"), "dist-tags": {} };
          }
          if (elapsed < 400_000) {
            return {
              ...f.metadata("4.0.0"),
              versions: { ...f.metadata("4.0.0").versions, [f.version]: f.published },
            };
          }
          return f.metadata();
        },
      });
      assert.equal(result.failed, false, result.errors);
      const elapsed = Date.now();
      assert.ok(
        elapsed >= 400_000 && elapsed <= 420_000,
        `registry became visible after ${elapsed}ms`,
      );
      if (mode === "metadata-only") {
        assert.ok(
          result.logs.some((line) => line.includes("latest=4.0.0")),
          "wait logs identify a stale latest tag",
        );
      }
      assert.equal(
        boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
          .length,
        mode === "recovery" ? 0 : 1,
      );
      assert.equal(
        boundary.calls.filter(
          ({ command, args }) => command === "gh" && args.includes("--draft=false"),
        ).length,
        1,
      );
      assert.equal(existsSync(join(f.source, "published")), false);
      for (const { cwd } of boundary.calls) {
        assert.equal(existsSync(cwd), false);
      }
    });
  }
});

await test("post-publication verification fails closed on HTTP, identity, integrity and shared visibility expiry", async (t) => {
  // These failure paths never mutate the retained artifacts. Share only those bytes, not publication state.
  const existing = publicationFixture(t, true);
  const scoped = publicationFixture(t);
  for (const kind of /** @type {const} */ ([
    "exact-403",
    "metadata-503",
    "network",
    "identity",
    "maintainer",
    "exact-integrity",
    "metadata-integrity",
    "exact-expiry",
    "exact-timeout-expiry",
    "metadata-expiry",
    "stage-name",
    "stage-missing-name",
    "stage-stub",
    "stage-version",
    "stage-tag",
    "stage-integrity",
    "stage-expiry",
  ])) {
    await t.test(kind, async (subtest) => {
      const f = kind.startsWith("stage-") ? scoped : existing;
      const boundary = publicationBoundary(subtest, f);
      const advance = virtualClock(subtest);
      const timeout = new AbortController();
      if (kind === "exact-timeout-expiry") {
        subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
      }
      let exactRequests = 0;
      let packageRequests = 0;
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: f.environment,
        published: () => {
          exactRequests++;
          if (kind === "network") {
            throw new TypeError("fixture network failure");
          }
          if (kind === "exact-timeout-expiry") {
            advance(900_000);
            const timeoutError = new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            );
            timeout.abort(timeoutError);
            throw timeoutError;
          }
          if (kind === "identity") {
            return { ...f.published, repository: { url: "https://github.com/other/package" } };
          }
          if (kind === "exact-integrity") {
            return { ...f.published, dist: { integrity: "sha512-other" } };
          }
          return f.published;
        },
        publishedStatus: () => {
          if (kind === "exact-403") {
            return 403;
          }
          return kind === "exact-expiry" || (kind === "metadata-expiry" && Date.now() < 850_000)
            ? 404
            : 200;
        },
        status: () => (boundary.published && kind === "metadata-503" ? 503 : 200),
        data: () => {
          packageRequests++;
          if (!boundary.published || kind === "metadata-expiry") {
            return f.metadata("4.0.0");
          }
          const data = f.metadata();
          if (kind === "maintainer") {
            data.maintainers = [{ name: "someone-else" }];
          }
          if (kind === "metadata-integrity") {
            readRecord(data.versions[f.version]).dist = { integrity: "sha512-other" };
          }
          if (kind.startsWith("stage-")) {
            data["dist-tags"].latest = kind === "stage-tag" ? "0.0.0-other" : "0.0.0-stage";
            data.versions[data["dist-tags"].latest] = {
              name: kind === "stage-name" ? "@other/pi-mcp-adapter" : f.name,
              version: kind === "stage-version" ? "0.0.0-beta" : "0.0.0-stage",
              stub: kind === "stage-stub" ? "true" : true,
            };
            if (kind === "stage-missing-name") {
              delete readRecord(data.versions[data["dist-tags"].latest]).name;
            }
            if (kind === "stage-integrity") {
              readRecord(data.versions[f.version]).dist = { integrity: "sha512-other" };
            }
          }
          return data;
        },
      });
      const reasons = {
        "exact-403": /HTTP 403/,
        "metadata-503": /HTTP 503/,
        network: /transport failed: fixture network failure/,
        identity: /repository identity/,
        maintainer: /not maintained/,
        "exact-integrity": /Published bytes differ/,
        "metadata-integrity": /Published bytes differ/,
        "exact-expiry": /visibility timed out/,
        "exact-timeout-expiry": /visibility timed out/,
        "metadata-expiry": /visibility timed out/,
        "stage-name": /Package name differs/,
        "stage-missing-name": /Package name differs/,
        "stage-stub": /stable x.y.z/,
        "stage-version": /stable x.y.z/,
        "stage-tag": /stable x.y.z/,
        "stage-integrity": /Published bytes differ/,
        "stage-expiry": /visibility timed out/,
      };
      refused(result, reasons[kind]);
      const elapsed = Date.now();
      if (kind === "exact-timeout-expiry") {
        assert.equal(elapsed, 900_000);
        assert.equal(exactRequests, 1);
      } else if (kind.endsWith("expiry")) {
        assert.ok(
          elapsed >= 880_000 && elapsed <= 900_000,
          `one shared deadline expired at ${elapsed}ms`,
        );
        const message =
          kind === "stage-expiry" ? /latest=0.0.0-stage/ : /package version entry missing/;
        assert.match(
          string(result.logs.at(-1)),
          kind === "exact-expiry" ? /exact version HTTP 404/ : message,
        );
      } else if (kind === "metadata-503" || kind === "network") {
        assert.equal(elapsed, 7500, "only the four transport backoffs should run");
        assert.equal(exactRequests, kind === "network" ? 5 : 1);
        assert.equal(packageRequests, kind === "metadata-503" ? 6 : 1);
      } else {
        assert.equal(elapsed, 0, "permanent failures must not be retried");
        assert.equal(exactRequests, 1);
        assert.equal(
          packageRequests,
          ["maintainer", "metadata-integrity"].includes(kind) || kind.startsWith("stage-") ? 2 : 1,
        );
      }
      assert.equal(
        boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
          .length,
        1,
      );
      assert.equal(
        boundary.calls.some(({ args }) => args.includes("--draft=false")),
        false,
      );
      for (const { cwd } of boundary.calls) {
        assert.equal(existsSync(cwd), false);
      }
    });
  }
});

await test("owned native staging latest waits after exact publication or recovery, never admitting a new candidate", async (t) => {
  for (const mode of ["bootstrap", "recovery", "plan", "preflight"]) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f, {
        bootstrap: mode === "bootstrap",
        recovery: mode === "recovery",
      });
      virtualClock(subtest);
      const staged = f.metadata();
      staged["dist-tags"].latest = "0.0.0-stage";
      staged.versions["0.0.0-stage"] = { name: f.name, version: "0.0.0-stage", stub: true };
      let packageRequests = 0;
      const result = await invoke(subtest, f, mode === "plan" ? "plan" : "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture" },
        published: f.published,
        status: () => (mode === "bootstrap" && !boundary.published ? 404 : 200),
        data: () => {
          if (++packageRequests === 1 && !["plan", "preflight"].includes(mode)) {
            return f.metadata();
          }
          return Date.now() < 400_000 ? staged : f.metadata();
        },
      });
      if (mode === "plan" || mode === "preflight") {
        refused(result, /stable x.y.z/);
        assert.equal(Date.now(), 0);
        assert.equal(
          boundary.calls.some(
            ({ command, args }) =>
              command === "npm" || args.includes("POST") || args[0] === "release",
          ),
          false,
        );
      } else {
        assert.equal(result.failed, false, result.errors);
        assert.equal(Date.now(), 400_000);
        assert.ok(result.logs.some((line) => line.includes("latest=0.0.0-stage")));
        assert.equal(
          result.requests.filter((url) => url.endsWith(`/${f.version}`)).length,
          1,
          "verified exact bytes are retained across latest retries",
        );
        assert.equal(
          boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
            .length,
          mode === "bootstrap" ? 1 : 0,
        );
        assert.equal(boundary.calls.filter(({ args }) => args.includes("--draft=false")).length, 1);
      }
      for (const { cwd } of boundary.calls) {
        assert.equal(existsSync(cwd), false);
      }
    });
  }
});

await test("CLI contract handles --help, missing/extra/unknown commands, and non-automatic channels", () => {
  const help = spawnSync(process.execPath, [cliPath, "--help"], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "" },
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /select inspects GitHub draft releases without mutating remote state/);
  assert.match(help.stdout, /writes any recovered candidate to --output/);

  const shortHelp = spawnSync(process.execPath, [cliPath, "-h"], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "malformed\ntoken" },
  });
  assert.equal(shortHelp.status, 0, shortHelp.stderr);
  assert.equal(shortHelp.stdout, help.stdout);

  for (const [args, repo, pattern] of /** @type {const} */ ([
    [[], repository, /Choose plan, select, prepare, verify, qualify, or publish/],
    [["plan", "extra"], repository, /Choose plan, select, prepare, verify, qualify, or publish/],
    [["bogus"], repository, /Unknown command/],
    [["plan"], "fitchmultz/pi-fitch-kit", /no enabled npm release channel/],
  ])) {
    const result = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: repo },
    });
    assert.equal(result.status, 1, `expected failure for ${args.join(" ")}`);
    assert.match(result.stderr, pattern);
  }
});

await test("unknown CLI flags fail without an unhandled import rejection", async (t) => {
  const result = await invoke(t, fixture(t), "verify", { args: ["--bogus"] });
  refused(result, /Unknown option '--bogus'/);
  assert.deepEqual(result.requests, []);
});

await test("plan refuses duplicate releases for the same tag and ignores prerelease drafts", async (t) => {
  const f = versionCommit(fixture(t));
  const duplicate = await invoke(t, f, "plan", {
    releasePages: [
      [
        { tag_name: `v${f.version}`, draft: true, prerelease: false, body: "" },
        { tag_name: `v${f.version}`, draft: true, prerelease: false, body: "" },
      ],
    ],
    args: ["--source-ref", f.ref],
  });
  refused(duplicate, /Multiple GitHub releases found for tag/);

  const data = metadata(f.version);
  readRecord(data.versions[f.version]).dist = { integrity: "sha512-saved-candidate" };
  const prereleaseDraft = await invoke(t, f, "plan", {
    data,
    releasePages: [
      [
        {
          tag_name: `v${f.version}`,
          draft: true,
          prerelease: true,
          body: releaseMarker(f.ref, "sha512-saved-candidate"),
        },
      ],
    ],
    args: ["--source-ref", f.ref],
  });
  assert.equal(prereleaseDraft.failed, false, prereleaseDraft.errors);
  assert.equal(prereleaseDraft.outputs.release, "false");
});

await test("select covers new candidates, published-without-draft, unrelated drafts, drift, duplicates, prereleases, and invalid receipt ids", async (t) => {
  const cases = /** @type {const} */ ([
    "new-candidate",
    "published-without-draft",
    "unrelated-draft",
    "notes-drift",
    "integrity-mismatch",
    "duplicate-releases",
    "prerelease-draft",
    "invalid-receipt-id",
  ]);
  for (const mode of cases) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, true);
      const receiptName = "verification-123-1.json";
      const receiptPath = join(f.directory, "release.json");
      const baseRelease = {
        tag_name: `v${f.version}`,
        draft: true,
        prerelease: mode === "prerelease-draft",
        body:
          mode === "unrelated-draft"
            ? "Manual draft without automation marker"
            : releaseMarker(f.ref, f.candidate.integrity),
        assets: [
          {
            id: mode === "invalid-receipt-id" ? 0 : 1,
            name: receiptName,
            digest: digestSha256(receiptPath),
          },
          {
            id: 2,
            name: f.candidate.filename,
            digest: digestSha256(join(f.directory, f.candidate.filename)),
          },
        ],
      };
      let releasePages = [[baseRelease]];
      if (mode === "new-candidate" || mode === "published-without-draft") {
        releasePages = [[]];
      } else if (mode === "duplicate-releases") {
        releasePages = [[baseRelease, baseRelease]];
      }
      if (mode === "notes-drift") {
        const saved = readObject(receiptPath);
        saved.notes = "Different release notes.";
        writeJson(receiptPath, saved);
        baseRelease.assets[0] = {
          id: 1,
          name: receiptName,
          digest: digestSha256(receiptPath),
        };
      }
      selectBoundary(subtest, f, releasePages, { [receiptName]: receiptPath });
      const data = mode === "new-candidate" ? f.metadata("4.0.0") : f.metadata(f.version);
      if (mode === "integrity-mismatch") {
        readRecord(data.versions[f.version]).dist = { integrity: "sha512-different" };
      }
      const selected = join(f.root, "selected");
      const result = await invoke(subtest, f, "select", {
        args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
        environment: f.environment,
        data,
      });
      if (mode === "new-candidate") {
        assert.equal(result.failed, false, result.errors);
        assert.deepEqual(result.outputs, { recovered: "false" });
        assert.equal(existsSync(selected), false);
      } else {
        const patterns = {
          "published-without-draft": /already published without a matching draft/,
          "unrelated-draft": /not this exact automation candidate/,
          "notes-drift": /notes differ from the exact source/,
          "integrity-mismatch": /Published bytes differ from the saved draft/,
          "duplicate-releases": /Multiple GitHub releases found/,
          "prerelease-draft": /not this exact automation candidate/,
          "invalid-receipt-id": /Invalid GitHub release receipt asset id/,
        };
        refused(result, patterns[mode]);
        assert.equal(existsSync(selected), false);
      }
    });
  }
});

await test("verifyArtifact rejects tampered notes, integrity, releaseSource, filenames, symlinks, and malformed host identities", async (t) => {
  const baseFixture = fixture(t);
  const baseArtifact = artifact(baseFixture);
  const cases = /** @type {const} */ ([
    "notes-mismatch",
    "empty-notes",
    "untrimmed-notes",
    "sha512-mismatch",
    "missing-release-source",
    "invalid-release-source",
    "wrong-release-source",
    "filename-dash",
    "filename-dot",
    "filename-slash",
    "filename-glob",
    "filename-control",
    "filename-reserved",
    "filename-ext",
    "symlink-tarball",
    "symlink-receipt",
    "symlink-notes",
    "missing-flavor",
    "missing-fork-version",
    "empty-fork-version",
    "missing-runtime-lock",
    "cohort-array",
    "cohort-empty-value",
    "typebox-non-string",
    "provenance-non-record",
    "observation-mismatch",
    "observation-version-mismatch",
    "fork-ref-invalid",
    "official-leading-zero",
    "official-provenance-version",
    "official-cohort-mismatch",
  ]);
  for (const kind of cases) {
    await t.test(kind, async (subtest) => {
      const f = baseFixture;
      const directory = join(f.root, `tamper-${kind}`);
      cpSync(baseArtifact.directory, directory, { recursive: true });
      const tarball = join(directory, baseArtifact.candidate.filename);
      const candidate = structuredClone(baseArtifact.candidate);
      const receiptPath = join(directory, "release.json");
      const notesPath = join(directory, "release-notes.md");
      /** @param {string} path */
      const replaceWithSymlink = (path) => {
        const external = join(directory, `external-${basename(path)}`);
        copyFileSync(path, external);
        rmSync(path);
        symlinkSync(external, path);
      };
      /** @type {Record<typeof kind, () => void>} */
      const mutations = {
        "notes-mismatch": () => {
          writeFileSync(join(directory, "release-notes.md"), "Tampered notes\n");
        },
        "empty-notes": () => {
          candidate.notes = "   ";
          writeFileSync(join(directory, "release-notes.md"), "\n");
        },
        "untrimmed-notes": () => {
          candidate.notes = " leading space";
          writeFileSync(join(directory, "release-notes.md"), "leading space\n");
        },
        "sha512-mismatch": () => {
          candidate.integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
        },
        "missing-release-source": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate).releaseSource);
        },
        "invalid-release-source": () => {
          candidate.releaseSource = "not-a-sha";
        },
        "wrong-release-source": () => {
          candidate.releaseSource = "9".repeat(40);
        },
        "filename-dash": () => {
          candidate.filename = "-evil.tgz";
        },
        "filename-dot": () => {
          candidate.filename = ".hidden.tgz";
        },
        "filename-slash": () => {
          candidate.filename = "sub/pkg.tgz";
        },
        "filename-glob": () => {
          candidate.filename = "pkg-*.tgz";
        },
        "filename-control": () => {
          candidate.filename = "pkg\n.tgz";
        },
        "filename-reserved": () => {
          candidate.filename = "release.json";
        },
        "filename-ext": () => {
          candidate.filename = "candidate.tar.gz";
        },
        "symlink-tarball": () => replaceWithSymlink(tarball),
        "symlink-receipt": () => replaceWithSymlink(receiptPath),
        "symlink-notes": () => replaceWithSymlink(notesPath),
        "missing-flavor": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate.hosts).fork);
        },
        "missing-fork-version": () => {
          delete (/** @type {Record<string,unknown>} */ (candidate.hosts.fork).version);
          delete (/** @type {Record<string,unknown>} */ (candidate.hosts.fork.observation).version);
        },
        "empty-fork-version": () => {
          candidate.hosts.fork.version = "";
          candidate.hosts.fork.observation.version = "";
        },
        "missing-runtime-lock": () => {
          delete (
            /** @type {Record<string,unknown>} */ (candidate.hosts.official).runtimeLockSha256
          );
        },
        "cohort-array": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official).cohort = ["9.8.7"];
        },
        "cohort-empty-value": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official).cohort = {
            [codingAgent]: "",
          };
        },
        "typebox-non-string": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official).companions = {
            typebox: true,
          };
        },
        "provenance-non-record": () => {
          /** @type {Record<string,unknown>} */ (candidate.hosts.official).provenance = true;
        },
        "observation-mismatch": () => {
          candidate.hosts.official.observation = {
            ...candidate.hosts.official.observation,
            cliSha256: "0".repeat(64),
          };
        },
        "observation-version-mismatch": () => {
          candidate.hosts.fork.observation.version = "9.8.8";
        },
        "fork-ref-invalid": () => {
          readRecord(candidate.hosts.fork.provenance).ref = "main";
        },
        "official-leading-zero": () => {
          candidate.hosts.official.version = "09.8.7";
          candidate.hosts.official.observation = {
            ...candidate.hosts.official.observation,
            version: "09.8.7",
          };
          candidate.hosts.official.provenance = {
            ...candidate.hosts.official.provenance,
            version: "09.8.7",
          };
        },
        "official-provenance-version": () => {
          readRecord(candidate.hosts.official.provenance).version = "9.8.8";
        },
        "official-cohort-mismatch": () => {
          readRecord(candidate.hosts.official.provenance).cohort = {
            [codingAgent]: "9.8.8",
          };
        },
      };
      if (kind !== "symlink-receipt" && kind !== "symlink-notes") {
        mutations[kind]();
      }
      writeJson(receiptPath, candidate);
      if (!["notes-mismatch", "empty-notes", "untrimmed-notes"].includes(kind)) {
        writeFileSync(notesPath, `${candidate.notes}\n`);
      }
      if (kind === "symlink-receipt" || kind === "symlink-notes") {
        mutations[kind]();
      }
      const nativeSpawnSync = childProcess.spawnSync;
      const mock = subtest.mock.method(
        childProcess,
        "spawnSync",
        (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
        ) => {
          if (command === "tar") {
            assertIsolatedTarEnv(options.env);
          }
          return nativeSpawnSync(command, args, options);
        },
      );
      syncBuiltinESMExports();
      subtest.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
      const result = await invoke(subtest, f, "verify", {
        environment: { AWS_SECRET_ACCESS_KEY: "ambient-secret" },
        args: ["--artifact", directory, "--source-ref", f.ref, "--release-source", f.ref],
      });
      const patterns = {
        "notes-mismatch": /Release notes differ from the candidate/,
        "empty-notes": /Release notes are empty or untrimmed/,
        "untrimmed-notes": /Release notes are empty or untrimmed/,
        "sha512-mismatch": /tarball integrity changed/,
        "missing-release-source": /missing a valid release source/,
        "invalid-release-source": /invalid release source/,
        "wrong-release-source": /different release source/,
        "filename-dash": /Invalid release filename/,
        "filename-dot": /Invalid release filename/,
        "filename-slash": /Invalid release filename/,
        "filename-glob": /Invalid release filename/,
        "filename-control": /Invalid release filename/,
        "filename-reserved": /Invalid release filename/,
        "filename-ext": /Invalid release filename/,
        "symlink-tarball": /must be a regular file/,
        "symlink-receipt": /Release receipt must be a regular file/,
        "symlink-notes": /Release notes must be a regular file/,
        "missing-flavor": /Missing fork artifact verification/,
        "missing-fork-version": /Missing fork host version/,
        "empty-fork-version": /Missing fork host version/,
        "missing-runtime-lock": /Missing official runtimeLockSha256/,
        "cohort-array": /Missing official host identity/,
        "cohort-empty-value": /Missing official host identity/,
        "typebox-non-string": /Missing official host identity/,
        "provenance-non-record": /Missing official host identity/,
        "observation-mismatch": /consumer used a different cliSha256/,
        "observation-version-mismatch": /consumer used a different version/,
        "fork-ref-invalid": /Missing exact fork host identity/,
        "official-leading-zero": /Missing exact official host identity/,
        "official-provenance-version": /Official host provenance differs/,
        "official-cohort-mismatch": /Official host cohort differs/,
      };
      refused(result, patterns[kind]);
    });
  }
});

await test("verify and qualify check frozen host identities against the artifact and fork", async (t) => {
  const f = publicationFixture(t, true);
  for (const [flag, value, reason] of /** @type {const} */ ([
    ["--official-version", "9.8.8", /Official artifact differs from this run's resolved host/],
    ["--fork-ref", "a".repeat(40), /Fork artifact differs from this run's resolved host/],
    ["--official-version", "", /stable x\.y\.z/],
    ["--fork-ref", "", /verify requires exact --fork-ref/],
  ])) {
    const result = await invoke(t, f, "verify", { args: [...f.args, flag, value] });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
  }
  const qualified = join(f.root, "qualified");
  const args = [...f.args, "--output", qualified];
  const environment = { ...f.environment, GH_TOKEN: "\nmalformed" };
  const result = await invoke(t, f, "qualify", { args, environment });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(readObject(join(qualified, "qualification.json")), readObject(f.qualification));
  const wrongFork = join(f.root, "other-fork");
  cpSync(f.fork, wrongFork, { recursive: true });
  const manifest = join(wrongFork, "manifest.json");
  const ref = "a".repeat(40);
  writeJson(manifest, { ...readObject(manifest), source: { commit: ref, dirty: false } });
  const receipt = join(wrongFork, "receipt.json");
  writeJson(receipt, {
    ...readObject(receipt),
    ref,
    artifactManifestSha256: fileSha256Hex(manifest),
  });
  const rejected = join(f.root, "not-qualified");
  const mismatch = await invoke(t, f, "qualify", {
    args: [...args, "--fork", wrongFork, "--output", rejected],
    environment,
  });
  refused(mismatch, /Fork artifact differs from the qualified host/);
  assert.equal(existsSync(rejected), false);
});

await test("packedManifest rejects non-package entries, parent traversal, duplicate entries, and glob plugin paths; releaseNotes normalizes CRLF", (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-release-evidence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const changelogDir = join(root, "crlf");
  mkdirSync(changelogDir);
  const notes = [
    "First line.",
    "",
    "```markdown",
    "## 1.0.0",
    "## Not a section",
    "```",
    "",
    "<!--",
    "## 1.0.0",
    "## Also not a section",
    "-->",
    "",
    "Last line.",
  ];
  const changelog = join(changelogDir, "CHANGELOG.md");
  writeFileSync(
    changelog,
    ["## 1.0.0", "", ...notes, "", "## 0.9.0", "", "Older.", ""].join("\r\n"),
  );
  assert.equal(releaseNotes(changelogDir, "1.0.0"), notes.join("\n"));
  const linkedChangelog = join(changelogDir, "linked.md");
  copyFileSync(changelog, linkedChangelog);
  rmSync(changelog);
  symlinkSync(linkedChangelog, changelog);
  assert.throws(() => releaseNotes(changelogDir, "1.0.0"), /CHANGELOG\.md must be a regular file/);

  // Helper to build a raw tar archive with arbitrary member paths (including duplicates or traversal)
  /** @param {[string, string][]} entries @param {string} outFile */
  const writeRawTgz = (entries, outFile) => {
    /** @type {Buffer[]} */
    const chunks = [];
    for (const [entryName, body] of entries) {
      const content = Buffer.from(body, "utf8");
      const header = Buffer.alloc(512);
      header.write(entryName, 0, 100, "utf8");
      header.write("0000644\0", 100, 8, "ascii");
      header.write("0000000\0", 108, 8, "ascii");
      header.write("0000000\0", 116, 8, "ascii");
      header.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
      header.write("00000000000\0", 136, 12, "ascii");
      header.fill(0x20, 148, 156);
      header.write("0", 156, 1, "ascii");
      header.write("ustar\0", 257, 6, "ascii");
      header.write("00", 263, 2, "ascii");
      let checksum = 0;
      for (const byte of header) {
        checksum += byte;
      }
      header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
      chunks.push(header, content);
      const rem = content.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem));
      }
    }
    chunks.push(Buffer.alloc(1024));
    writeFileSync(outFile, Buffer.concat(chunks));
  };

  const outside = join(root, "outside.tar");
  writeRawTgz(
    [
      ["package/package.json", JSON.stringify({ name: "pi-oracle", version: "1.0.0" })],
      ["evil.txt", "nope"],
    ],
    outside,
  );
  assert.throws(() => packedManifest(outside), /Unexpected archive entry outside package\//);

  const traversal = join(root, "traversal.tar");
  writeRawTgz(
    [
      ["package/package.json", JSON.stringify({ name: "pi-oracle", version: "1.0.0" })],
      ["package/sub/../escape.txt", "nope"],
    ],
    traversal,
  );
  assert.throws(() => packedManifest(traversal), /parent traversal/);

  const duplicate = join(root, "duplicate.tar");
  writeRawTgz(
    [
      ["package/package.json", JSON.stringify({ name: "pi-oracle", version: "1.0.0" })],
      ["package/package.json", JSON.stringify({ name: "pi-oracle", version: "9.9.9" })],
    ],
    duplicate,
  );
  assert.throws(() => packedManifest(duplicate), /Duplicate archive entry/);

  const globPlugin = join(root, "glob-plugin.tar");
  writeRawTgz(
    [
      [
        "package/package.json",
        JSON.stringify({ name: "pi-oracle", version: "1.0.0", chord: { plugins: ["plugins/*"] } }),
      ],
      ["package/plugins/[a]/plugin.json", JSON.stringify({ version: "1.0.0" })],
    ],
    globPlugin,
  );
  assert.throws(() => packedManifest(globPlugin), /Unsafe archive extraction path/);

  const dottedPlugin = join(root, "dotted-plugin.tar");
  writeRawTgz(
    [
      [
        "package/package.json",
        JSON.stringify({ name: "pi-oracle", version: "1.0.0", chord: { plugins: ["roam"] } }),
      ],
      ["package/./roam/plugin.json", JSON.stringify({ version: "9.9.9" })],
    ],
    dottedPlugin,
  );
  for (const PATH of new Set([process.env.PATH, gnuTarPath()])) {
    assert.throws(
      () => packedManifest(dottedPlugin, { ...process.env, PATH, TAR_OPTIONS: "--no-such-option" }),
      /roam\/plugin\.json version differs from package\.json/,
    );
  }
});

await test("deterministicTgz emits each canonical member once and strips TAR_OPTIONS", (t) => {
  const root = mkdtempSync(join(tmpdir(), "npm-release-det-tgz-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceDir = join(root, "src");
  mkdirSync(join(sourceDir, "tarballs"), { recursive: true });
  writeFileSync(join(sourceDir, "receipt.json"), '{"ref":"aaa"}\n');
  writeFileSync(join(sourceDir, "package.json"), '{"packages":[]}\n');
  writeFileSync(join(sourceDir, "tarballs/pkg.tgz"), "tarball-bytes");

  const baseEnv = {
    ...isolatedEnvironment(join(root, "isolated")),
    PATH: gnuTarPath(),
    TAR_OPTIONS: "--nonexistent-tar-option",
  };
  const firstPath = join(root, "first.tgz");
  const secondPath = join(root, "second.tgz");
  deterministicTgz(
    sourceDir,
    ["tarballs/pkg.tgz", "receipt.json", "package.json"],
    firstPath,
    baseEnv,
  );
  utimesSync(join(sourceDir, "receipt.json"), 1_700_000_000, 1_700_000_000);
  utimesSync(join(sourceDir, "package.json"), 1_800_000_000, 1_800_000_000);
  deterministicTgz(
    sourceDir,
    ["package.json", "./package.json", "receipt.json", "tarballs/pkg.tgz", "receipt.json"],
    secondPath,
    baseEnv,
  );
  assert.deepEqual(readFileSync(firstPath), readFileSync(secondPath));

  const listed = exec("tar", ["-tzf", firstPath], root).split("\n");
  assert.deepEqual(listed, ["package.json", "receipt.json", "tarballs/pkg.tgz"]);
  const extracted = join(root, "extracted");
  mkdirSync(extracted);
  exec("tar", ["-xzf", firstPath, "-C", extracted], root);
  assert.equal(readFileSync(join(extracted, "receipt.json"), "utf8"), '{"ref":"aaa"}\n');
  assert.equal(readFileSync(join(extracted, "package.json"), "utf8"), '{"packages":[]}\n');
  assert.equal(readFileSync(join(extracted, "tarballs/pkg.tgz"), "utf8"), "tarball-bytes");

  assert.throws(
    () => deterministicTgz(sourceDir, [], join(root, "empty.tgz"), baseEnv),
    /at least one member/,
  );
  for (const badMember of ["", "/etc/passwd", "-bad", "../escape", "sub/../escape", "bad\\path"]) {
    assert.throws(
      () => deterministicTgz(sourceDir, [badMember], join(root, "bad.tgz"), baseEnv),
      /Unsafe archive member path/,
      badMember,
    );
  }
  symlinkSync(join(sourceDir, "receipt.json"), join(sourceDir, "link.json"));
  assert.throws(
    () => deterministicTgz(sourceDir, ["link.json"], join(root, "symlink.tgz"), baseEnv),
    /must be a regular file/,
  );
  assert.throws(
    () => deterministicTgz(sourceDir, ["tarballs"], join(root, "dir.tgz"), baseEnv),
    /must be a regular file/,
  );
  const colonArchive = join(root, "host:archive.tgz");
  deterministicTgz(sourceDir, ["receipt.json"], colonArchive, baseEnv);
  assert.ok(existsSync(colonArchive));
});

await test("publish captures exact GitHub API payloads, enforces asset idempotency/tamper, annotated tag safety, and token guards", async (t) => {
  await t.test("fresh publish payloads and markers", async (subtest) => {
    const f = publicationFixture(subtest, true);
    const boundary = publicationBoundary(subtest, f);
    const result = await invoke(subtest, f, "publish", {
      args: [...f.args, "--qualification", f.qualification],
      environment: f.environment,
      data: () => (boundary.published ? f.metadata() : f.metadata("4.0.0")),
      published: f.published,
    });
    assert.equal(result.failed, false, result.errors);

    const tagCall = boundary.calls.find(
      ({ command, args }) => command === "gh" && args[1] === `repos/${f.repository}/git/tags`,
    );
    assert.ok(tagCall && typeof tagCall.input === "string");
    assert.deepEqual(JSON.parse(tagCall.input), {
      tag: `v${f.version}`,
      message: `${f.name} ${f.version}`,
      object: f.ref,
      type: "commit",
    });

    const refCall = boundary.calls.find(
      ({ command, args }) => command === "gh" && args[1] === `repos/${f.repository}/git/refs`,
    );
    assert.ok(refCall && typeof refCall.input === "string");
    assert.deepEqual(JSON.parse(refCall.input), {
      ref: `refs/tags/v${f.version}`,
      sha: "c".repeat(40),
    });

    const releaseCall = boundary.calls.find(
      ({ command, args }) => command === "gh" && args[1] === `repos/${f.repository}/releases`,
    );
    assert.ok(releaseCall && typeof releaseCall.input === "string");
    const releasePayload = readRecord(JSON.parse(releaseCall.input));
    assert.equal(releasePayload.tag_name, `v${f.version}`);
    assert.equal(releasePayload.draft, true);
    assert.ok(string(releasePayload.body).includes(`\n${sourceMarker(f.ref)}\n`));
    assert.ok(
      string(releasePayload.body).includes(`\n${releaseMarker(f.ref, f.candidate.integrity)}\n`),
    );

    const uploads = boundary.calls.filter(
      ({ command, args }) => command === "gh" && args[0] === "release" && args[1] === "upload",
    );
    assert.equal(uploads.length, 4);
    assert.ok(uploads.some(({ args }) => string(args[3]).endsWith(f.candidate.filename)));
    assert.ok(uploads.some(({ args }) => string(args[3]).endsWith("verification-123-1.json")));
    assert.ok(uploads.some(({ args }) => string(args[3]).endsWith("qualification-123-1.json")));
    assert.ok(uploads.some(({ args }) => /fork-host-[a-f0-9]{64}\.tgz$/.test(string(args[3]))));
  });

  await t.test(
    "existing asset idempotency skips matching assets and rejects tampered assets",
    async (subtest) => {
      for (const mode of ["matching", "tampered"]) {
        await subtest.test(mode, async (caseTest) => {
          const f = publicationFixture(caseTest, true);
          const existingAssets = [
            {
              name: f.candidate.filename,
              digest:
                mode === "matching" ? `sha256:${f.candidate.sha256}` : `sha256:${"0".repeat(64)}`,
            },
            {
              name: "verification-123-1.json",
              digest: digestSha256(join(f.directory, "release.json")),
            },
          ];
          const boundary = publicationBoundary(caseTest, f, {
            recovery: true,
            releaseListOverride: [
              [
                {
                  tag_name: `v${f.version}`,
                  draft: true,
                  prerelease: false,
                  body: releaseMarker(f.ref, f.candidate.integrity),
                  assets: existingAssets,
                },
              ],
            ],
          });
          const result = await invoke(caseTest, f, "publish", {
            args: [...f.args, "--qualification", f.qualification],
            environment: f.environment,
            data: f.metadata(),
            published: f.published,
          });
          if (mode === "matching") {
            assert.equal(result.failed, false, result.errors);
            const uploads = boundary.calls.filter(
              ({ command, args }) =>
                command === "gh" && args[0] === "release" && args[1] === "upload",
            );
            const forkUpload = uploads[0];
            assert.ok(forkUpload?.uploadSha256 !== undefined);
            assert.deepEqual(
              uploads.map(({ args }) => basename(string(args[3]))),
              [`fork-host-${forkUpload.uploadSha256}.tgz`, "qualification-123-1.json"],
            );
          } else {
            refused(result, /Existing GitHub release asset differs/);
            assert.equal(
              boundary.calls.some(({ uploadSha256 }) => uploadSha256 !== undefined),
              false,
            );
          }
        });
      }
    },
  );

  await t.test(
    "annotated tag dereference succeeds for valid chains and fails closed on bad SHA, cycle, or depth > 16",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      const tagA = "1".repeat(40);
      const tagB = "2".repeat(40);
      await subtest.test("valid 2-hop chain", async (caseTest) => {
        const boundary = publicationBoundary(caseTest, f, {
          recovery: true,
          existingRefResponse: [
            { ref: `refs/tags/v${f.version}`, object: { type: "tag", sha: tagA } },
          ],
          tagObjects: {
            [tagA]: { object: { type: "tag", sha: tagB } },
            [tagB]: { object: { type: "commit", sha: f.ref } },
          },
        });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: f.environment,
          data: f.metadata(),
          published: f.published,
        });
        assert.equal(result.failed, false, result.errors);
        assert.equal(
          boundary.calls.some(({ args }) => args[1] === `repos/${f.repository}/git/tags`),
          false,
        );
      });
      await subtest.test("invalid tag SHA", async (caseTest) => {
        publicationBoundary(caseTest, f, {
          existingRefResponse: [
            { ref: `refs/tags/v${f.version}`, object: { type: "tag", sha: "not-hex" } },
          ],
        });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: f.environment,
          data: f.metadata("4.0.0"),
        });
        refused(result, /Invalid annotated tag object SHA/);
      });
      await subtest.test("tag cycle", async (caseTest) => {
        publicationBoundary(caseTest, f, {
          existingRefResponse: [
            { ref: `refs/tags/v${f.version}`, object: { type: "tag", sha: tagA } },
          ],
          tagObjects: {
            [tagA]: { object: { type: "tag", sha: tagB } },
            [tagB]: { object: { type: "tag", sha: tagA } },
          },
        });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: f.environment,
          data: f.metadata("4.0.0"),
        });
        refused(result, /depth limit or formed a cycle/);
      });
      await subtest.test("chain depth > 16", async (caseTest) => {
        /** @type {Record<string,object>} */
        const chain = {};
        for (let i = 0; i < 18; i++) {
          const cur = String(i).padStart(40, "0");
          const next = String(i + 1).padStart(40, "0");
          chain[cur] = { object: { type: "tag", sha: next } };
        }
        publicationBoundary(caseTest, f, {
          existingRefResponse: [
            {
              ref: `refs/tags/v${f.version}`,
              object: { type: "tag", sha: "0".repeat(40) },
            },
          ],
          tagObjects: chain,
        });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: f.environment,
          data: f.metadata("4.0.0"),
        });
        refused(result, /depth limit or formed a cycle/);
      });
    },
  );

  await t.test(
    "missing RELEASE_TAG_TOKEN, missing GH_TOKEN, and invalid created tag SHA fail before mutating refs",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      await subtest.test("missing RELEASE_TAG_TOKEN", async (caseTest) => {
        const first = publicationFixture(caseTest);
        const boundary = publicationBoundary(caseTest, first, { bootstrap: true });
        const result = await invoke(caseTest, first, "publish", {
          args: [...first.args, "--qualification", first.qualification],
          environment: {
            ...first.environment,
            RELEASE_TAG_TOKEN: undefined,
            NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture",
          },
          status: 404,
          data: null,
        });
        refused(result, /RELEASE_TAG_TOKEN/);
        assert.equal(
          boundary.calls.some(({ command, args }) => command === "npm" || args.includes("POST")),
          false,
          "must not authenticate with npm or create a tag object without RELEASE_TAG_TOKEN",
        );
      });
      await subtest.test("invalid created tag SHA", async (caseTest) => {
        const boundary = publicationBoundary(caseTest, f, { createdTagSha: "not-a-sha" });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: f.environment,
          data: f.metadata("4.0.0"),
        });
        refused(result, /Created tag object SHA is invalid/);
        assert.equal(
          boundary.calls.some(({ args }) => args[1] === `repos/${f.repository}/git/refs`),
          false,
        );
      });
      await subtest.test("missing GH_TOKEN", async (caseTest) => {
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: { ...f.environment, GH_TOKEN: undefined },
          data: f.metadata("4.0.0"),
        });
        refused(result, /Publication requires GH_TOKEN/);
      });
    },
  );

  await t.test(
    "NPM_BOOTSTRAP_TOKEN trims whitespace and rejects embedded newlines",
    async (subtest) => {
      await subtest.test("trims surrounding whitespace", async (caseTest) => {
        const f = publicationFixture(caseTest);
        const boundary = publicationBoundary(caseTest, f, {
          bootstrap: true,
          expectedBootstrapToken: "trimmed-token",
        });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "  trimmed-token \t " },
          status: () => (boundary.published ? 200 : 404),
          data: () => (boundary.published ? f.metadata() : null),
          published: f.published,
        });
        assert.equal(result.failed, false, result.errors);
      });
      await subtest.test("rejects embedded newline", async (caseTest) => {
        const f = publicationFixture(caseTest);
        publicationBoundary(caseTest, f, { bootstrap: true });
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "line1\nline2" },
          status: 404,
          data: null,
        });
        refused(result, /must not contain newline/);
      });
    },
  );

  await t.test(
    "checkRegistry rejects published version with wrong repository identity before writes",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      const boundary = publicationBoundary(subtest, f);
      const bad = f.metadata("4.0.0");
      bad.versions[f.version] = {
        name: f.name,
        version: f.version,
        repository: { url: "https://github.com/other/pi-oracle.git" },
        dist: { integrity: f.candidate.integrity },
      };
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: f.environment,
        data: bad,
      });
      refused(result, /repository identity/);
      assert.equal(
        boundary.calls.some(({ command, args }) => command === "npm" || args.includes("POST")),
        false,
      );
    },
  );

  await t.test(
    "verifyPublication retries per-attempt TimeoutError while deadline still has remaining time",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      const boundary = publicationBoundary(subtest, f);
      const advance = virtualClock(subtest);
      /** @type {AbortController | undefined} */
      let activeTimeout;
      subtest.mock.method(AbortSignal, "timeout", () => {
        activeTimeout = new AbortController();
        return activeTimeout.signal;
      });
      let exactAttempts = 0;
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: f.environment,
        data: () => (boundary.published ? f.metadata() : f.metadata("4.0.0")),
        published: () => {
          exactAttempts++;
          if (exactAttempts === 1) {
            advance(30_000);
            const timeoutError = new DOMException(
              "The operation was aborted due to timeout",
              "TimeoutError",
            );
            activeTimeout?.abort(timeoutError);
            throw timeoutError;
          }
          return f.published;
        },
      });
      assert.equal(result.failed, false, result.errors);
      assert.equal(exactAttempts, 2);
      assert.ok(result.logs.some((line) => line.includes("registry request timed out")));
    },
  );
});

await test("verifyQualification, publicationInputs, and verifyEnvironment reject malformed receipts, jobs, and policies", async (t) => {
  await t.test(
    "publicationInputs rejects repo mismatch, missing OIDC, and invalid run/ref values",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      /** @type {[Record<string,string|undefined>, string[], RegExp][]} */
      const cases = [
        [
          { ...f.environment, GITHUB_REPOSITORY: "fitchmultz/other" },
          ["--repository", f.repository, ...f.args, "--qualification", f.qualification],
          /Caller repository differs from GITHUB_REPOSITORY/,
        ],
        [
          { ...f.environment, ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined },
          [...f.args, "--qualification", f.qualification],
          /OIDC permission is missing/,
        ],
        [
          { ...f.environment, GITHUB_RUN_ID: "0" },
          [...f.args, "--qualification", f.qualification],
          /Missing GitHub run identity/,
        ],
        [
          { ...f.environment, GITHUB_RUN_ATTEMPT: "01" },
          [...f.args, "--qualification", f.qualification],
          /Missing GitHub run attempt/,
        ],
        [
          f.environment,
          [
            "--artifact",
            f.directory,
            "--fork",
            f.fork,
            "--source-ref",
            "not-hex",
            "--release-source",
            f.ref,
            "--official-version",
            "9.8.7",
            "--fork-ref",
            forkRef,
            "--qualification",
            f.qualification,
          ],
          /publish requires exact --source-ref/,
        ],
        [
          f.environment,
          [
            "--artifact",
            f.directory,
            "--fork",
            f.fork,
            "--source-ref",
            f.ref,
            "--release-source",
            "not-hex",
            "--official-version",
            "9.8.7",
            "--fork-ref",
            forkRef,
            "--qualification",
            f.qualification,
          ],
          /publish requires exact --release-source/,
        ],
      ];
      for (const [environment, args, pattern] of cases) {
        const result = await invoke(subtest, f, "publish", { environment, args });
        refused(result, pattern);
      }
    },
  );

  await t.test(
    "verifyQualification rejects invalid receipt or GitHub job evidence",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      /** @type {[string, RegExp, {receipt?: object, job?: object, pages?: (job: object) => object[]}?][]} */
      const cases = [
        ["bad-schema", /Unexpected release qualification schema/, { receipt: { schema: 2 } }],
        ["wrong-run-id", /different workflow run/, { receipt: { run_id: "456" } }],
        ["wrong-run-attempt", /later run attempt/, { receipt: { run_attempt: "2" } }],
        ["wrong-head", /different source commit/, { receipt: { head: "0".repeat(40) } }],
        ["wrong-sha256", /tested a different tarball/, { receipt: { sha256: "0".repeat(64) } }],
        [
          "wrong-release-sha256",
          /tested different host identities/,
          { receipt: { release_sha256: "0".repeat(64) } },
        ],
        ["wrong-job-run-id", /job came from a different run/, { job: { run_id: "456" } }],
        ["wrong-job-run-attempt", /job came from a different attempt/, { job: { run_attempt: 2 } }],
        [
          "wrong-job-head-sha",
          /job came from a different source commit/,
          { job: { head_sha: "0".repeat(40) } },
        ],
        ["wrong-job-status", /qualification has not completed/, { job: { status: "in_progress" } }],
        [
          "wrong-job-conclusion",
          /qualification did not succeed/,
          { job: { conclusion: "failure" } },
        ],
        ["bad-timestamp", /invalid execution timestamps/, { job: { started_at: "1" } }],
        [
          "reversed-timestamps",
          /invalid execution timestamps/,
          { job: { completed_at: "2026-10-31T13:50:00Z" } },
        ],
        [
          "zero-jobs",
          /Expected one Release qualification job/,
          { pages: () => [{ total_count: 0, jobs: [] }] },
        ],
        [
          "two-jobs",
          /Expected one Release qualification job/,
          { pages: (job) => [{ total_count: 2, jobs: [job, job] }] },
        ],
        [
          "missing-total-count",
          /Invalid workflow jobs total_count/,
          { pages: (job) => [{ jobs: [job] }] },
        ],
        [
          "missing-total-count-later-page",
          /Invalid workflow jobs total_count/,
          {
            pages: (job) => [{ total_count: 1, jobs: [job] }, { jobs: [] }],
          },
        ],
        ["no-pages", /Invalid workflow jobs total_count/, { pages: () => [] }],
        [
          "bad-total-count",
          /count does not match total_count/,
          {
            pages: (job) => [
              { total_count: 1, jobs: [job] },
              { total_count: 2, jobs: [] },
            ],
          },
        ],
      ];
      for (const [mode, reason, { receipt, job, pages } = {}] of cases) {
        await subtest.test(mode, async (caseTest) => {
          const qualificationPath = receipt
            ? join(f.root, `qualification-${mode}.json`)
            : f.qualification;
          if (receipt) {
            writeJson(qualificationPath, { ...readObject(f.qualification), ...receipt });
          }
          const evidence = {
            name: "Release qualification",
            run_id: f.environment.GITHUB_RUN_ID,
            run_attempt: 1,
            head_sha: f.ref,
            status: "completed",
            conclusion: "success",
            runner_id: 77,
            runner_name: "GitHub Actions 77",
            started_at: "2026-10-31T13:54:31Z",
            completed_at: "2026-10-31T13:56:26Z",
            ...job,
          };
          const boundary = publicationBoundary(caseTest, f, {
            qualificationPages: () => pages?.(evidence) ?? [{ total_count: 1, jobs: [evidence] }],
          });
          const result = await invoke(caseTest, f, "publish", {
            args: [...f.args, "--qualification", qualificationPath],
            environment: f.environment,
            data: f.metadata("4.0.0"),
          });
          refused(result, reason);
          assert.deepEqual(result.requests, []);
          assert.ok(
            boundary.calls.every(
              ({ command, args }) =>
                command === "gh" && args[1]?.includes("/actions/runs/") === true,
            ),
          );
        });
      }
    },
  );

  await t.test(
    "verifyEnvironment rejects protected_branches, total_count mismatch, and extra branches",
    async (subtest) => {
      const f = publicationFixture(subtest, true);
      for (const [label, opts, pattern] of /** @type {const} */ ([
        [
          "protected_branches",
          {
            environmentPolicy: { custom_branch_policies: true, protected_branches: true },
          },
          /arbitrary protected branches/,
        ],
        [
          "total_count mismatch",
          {
            branchPoliciesResponse: {
              total_count: 2,
              branch_policies: [{ name: "main", type: "branch" }],
            },
          },
          /branch policy count differs/,
        ],
        [
          "extra branch",
          {
            branchPoliciesResponse: {
              total_count: 2,
              branch_policies: [
                { name: "main", type: "branch" },
                { name: "release/*", type: "branch" },
              ],
            },
          },
          /unexpected branch or tag/,
        ],
      ])) {
        await subtest.test(label, async (caseTest) => {
          publicationBoundary(caseTest, f, opts);
          const result = await invoke(caseTest, f, "publish", {
            args: [...f.args, "--qualification", f.qualification],
            environment: f.environment,
            data: f.metadata("4.0.0"),
          });
          refused(result, pattern);
        });
      }
    },
  );
});

await test("prepare validates --recovered and exact host/source options before calling prepareHost", async (t) => {
  const f = publicationFixture(t, true);
  const output = join(f.root, "not-prepared");
  const later = exec(
    "git",
    ["commit-tree", "HEAD^{tree}", "-p", f.ref, "-m", "Later commit"],
    f.source,
  );
  for (const [options, reason] of /** @type {const} */ ([
    [
      [
        "--recovered",
        f.directory,
        "--recovered-sha256",
        f.candidate.sha256,
        "--recovered-receipt-sha256",
        "0".repeat(64),
      ],
      /Selected draft receipt changed/,
    ],
    [["--official-version", "09.8.7"], /stable x\.y\.z/],
    [["--fork-ref", "main"], /prepare requires exact --fork-ref/],
    [["--source-ref", ""], /Invalid --source-ref/],
    [["--release-source", later], /not an ancestor of the candidate commit/],
    [["--recovered-sha256", f.candidate.sha256], /Invalid --recovered directory/],
    [
      ["--recovered-receipt-sha256", fileSha256Hex(join(f.directory, "release.json"))],
      /Invalid --recovered directory/,
    ],
  ])) {
    const result = await invoke(t, f, "prepare", {
      args: [...f.args, "--output", output, ...options],
      environment: { GH_TOKEN: "" },
    });
    refused(result, reason);
    assert.deepEqual(result.requests, []);
    assert.equal(existsSync(output), false);
  }
});

await test("a failed consumer install cannot leave partial prepare output or change recovered bytes", async (t) => {
  const f = publicationFixture(t, true);
  const releasePath = join(f.directory, "release.json");
  const original = new Map(
    readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
  );
  const nativeSpawnSync = childProcess.spawnSync;
  const ai = "@earendil-works/pi-ai";
  const version = "9.8.7";
  /** @type {string[]} */
  const staged = [];
  const mock = t.mock.method(
    childProcess,
    "spawnSync",
    (
      /** @type {string} */ command,
      /** @type {string[]} */ args,
      /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
    ) => {
      if (command !== "npm") {
        return nativeSpawnSync(command, args, options);
      }
      const cwd = string(options.cwd);
      if (args[0] === "ci") {
        for (const pkg of [codingAgent, ai, "typebox"]) {
          const directory = join(cwd, "node_modules", pkg);
          mkdirSync(join(directory, "dist"), { recursive: true });
          writeJson(join(directory, "package.json"), {
            name: pkg,
            version,
            bin: { pi: "dist/cli.js" },
          });
          writeFileSync(join(directory, "dist/index.js"), "");
          writeFileSync(join(directory, "dist/cli.js"), "");
        }
        const lockPath = join(cwd, "package-lock.json");
        const lock = readObject(lockPath);
        readRecord(readRecord(lock.packages)[`node_modules/${codingAgent}`]).integrity =
          "sha512-fixture";
        writeJson(lockPath, lock);
      } else if (args[0] === "ls") {
        const dependencies = { [codingAgent]: { version }, [ai]: { version } };
        return { status: 0, stdout: JSON.stringify({ dependencies }), stderr: "" };
      } else {
        assert.deepEqual(args, ["install", "--omit=dev"]);
        const file = string(readRecord(readObject(join(cwd, "package.json")).dependencies)[f.name]);
        assert.match(file, /^file:/);
        const tarball = file.slice("file:".length);
        assert.equal(fileSha256Hex(tarball), f.candidate.sha256);
        staged.push(tarball);
        return { status: 42, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  for (const output of [join(f.root, "uncreated"), f.directory]) {
    const result = await invoke(t, f, "prepare", {
      args: [
        ...f.args,
        "--output",
        output,
        "--recovered",
        f.directory,
        "--recovered-sha256",
        f.candidate.sha256,
        "--recovered-receipt-sha256",
        fileSha256Hex(releasePath),
      ],
    });
    refused(result, /npm exited 42/);
    const tarball = staged.at(-1);
    assert.ok(tarball?.endsWith(`/candidate/${f.candidate.filename}`) === true);
    assert.equal(existsSync(tarball), false);
    if (output !== f.directory) {
      assert.equal(existsSync(output), false);
    }
    assert.deepEqual(
      new Map(
        readdirSync(f.directory).map((file) => [file, fileSha256Hex(join(f.directory, file))]),
      ),
      original,
    );
  }
  assert.equal(staged.length, 2);
});
