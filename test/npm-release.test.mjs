import assert from "node:assert/strict";
import fleet from "../fleet.json" with { type: "json" };
import childProcess, { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import test from "node:test";
import timers from "node:timers/promises";
import { codingAgent, writeJson, readObject, readRecord, string } from "../scripts/common.mjs";
import { officialHost } from "./fixtures/official-host.mjs";

import { packResult } from "../scripts/npm-package.mjs";
const repository = "fitchmultz/pi-oracle";
const name = "pi-oracle";
const repositoryUrl = `git+https://github.com/${repository}.git`;
const forkRef = "b".repeat(40);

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
    GITHUB_REPOSITORY: repo,
    GITHUB_OUTPUT: context.output,
    GH_TOKEN: undefined,
    GITHUB_ACTIONS: undefined,
    GITHUB_REF: undefined,
    GITHUB_WORKFLOW_REF: undefined,
    GITHUB_SHA: undefined,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined,
    ACTIONS_ID_TOKEN_REQUEST_URL: undefined,
    GITHUB_RUN_ID: undefined,
    GITHUB_RUN_ATTEMPT: undefined,
    NPM_BOOTSTRAP_TOKEN: undefined,
    NODE_AUTH_TOKEN: undefined,
    NPM_TOKEN: undefined,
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
    /** @type {Record<string,string>} */
    const outputs = Object.fromEntries(
      (existsSync(context.output)
        ? readFileSync(context.output, "utf8").trim().split("\n")
        : []
      ).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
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
  for (const packageName of [
    "pi-subagents",
    "pi-agent-browser-native",
    "pi-apply-edits",
    "pi-oracle",
    "pi-cursor-sdk",
    "pi-zai-mcp",
    "pi-codex-goal",
    "pi-posthorse",
    "pi-mcp-adapter",
  ]) {
    const repo = `fitchmultz/${packageName}`;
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
  const hash = (file) =>
    createHash("sha256")
      .update(readFileSync(join(fork, file)))
      .digest("hex");
  const forkPackage = {
    name: codingAgent,
    version: "9.8.7",
    file: forkTarball,
    sha256: hash(forkTarball),
    integrity: `sha512-${createHash("sha512")
      .update(readFileSync(join(fork, forkTarball)))
      .digest("base64")}`,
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
    sha256: createHash("sha256").update(readFileSync(tarball)).digest("hex"),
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
    release_sha256: createHash("sha256")
      .update(readFileSync(join(directory, "release.json")))
      .digest("hex"),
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

await test("an unfinished published draft selects its original release bytes before qualification", async (t) => {
  for (const mode of ["matching", "changed-digest"]) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest, true);
      const receiptName = "verification-123-1.json";
      /** @param {string} file */
      const digest = (file) =>
        `sha256:${createHash("sha256").update(readFileSync(file)).digest("hex")}`;
      const release = {
        tag_name: `v${f.version}`,
        draft: true,
        body: `<!-- pi-npm-release: ${f.ref} ${f.candidate.integrity} -->`,
        assets: [
          {
            id: 1,
            name: receiptName,
            digest:
              mode === "changed-digest"
                ? "sha256:invalid"
                : digest(join(f.directory, "release.json")),
          },
          {
            id: 2,
            name: f.candidate.filename,
            digest: digest(join(f.directory, f.candidate.filename)),
          },
        ],
      };
      const nativeSpawnSync = childProcess.spawnSync;
      const mock = subtest.mock.method(
        childProcess,
        "spawnSync",
        (
          /** @type {string} */ command,
          /** @type {string[]} */ args,
          /** @type {import("node:child_process").SpawnSyncOptionsWithStringEncoding} */ options,
        ) => {
          if (command !== "gh") {
            return nativeSpawnSync(command, args, options);
          }
          if (args[0] === "api") {
            return { status: 0, stdout: JSON.stringify([[release]]), stderr: "" };
          }
          assert.equal(args[0], "release");
          const file = string(args[args.indexOf("--pattern") + 1]);
          const destination = string(args[args.indexOf("--dir") + 1]);
          copyFileSync(
            join(f.directory, file === receiptName ? "release.json" : file),
            join(destination, file),
          );
          return { status: 0, stdout: "", stderr: "" };
        },
      );
      syncBuiltinESMExports();
      subtest.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
      const selected = join(f.root, "selected");
      const result = await invoke(subtest, f, "select", {
        args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
        environment: f.environment,
        data: f.metadata(),
      });
      if (mode === "matching") {
        assert.equal(result.failed, false, result.errors);
        assert.equal(result.outputs.recovered, "true");
        assert.equal(result.outputs.sha256, f.candidate.sha256);
        assert.equal(
          digest(join(selected, f.candidate.filename)),
          digest(join(f.directory, f.candidate.filename)),
        );
      } else {
        refused(result, /receipt checksum differs from GitHub/);
        assert.equal(existsSync(selected), false);
      }
    });
  }
});

/** @param {import("node:test").TestContext} t @param {ReturnType<typeof publicationFixture>} f @param {{guard?:string,bootstrap?:boolean,recovery?:boolean,qualificationJobs?:(attempt:number)=>object[]}} [options] */
function publicationBoundary(
  t,
  f,
  { guard, bootstrap = false, recovery = false, qualificationJobs } = {},
) {
  /** @type {{command:string,args:string[],cwd:string}[]} */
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
        const env = options.env ?? process.env;
        assert.equal(
          env.NPM_BOOTSTRAP_TOKEN,
          undefined,
          "artifact inspection must not inherit bootstrap credentials",
        );
        assert.equal(env.NODE_AUTH_TOKEN, undefined);
        assert.equal(env.NPM_TOKEN, undefined);
        assert.equal(
          env.RUNNER_ENVIRONMENT,
          undefined,
          "runner context must not reach artifact inspection",
        );
        assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
      }
      if (command !== "gh" && command !== "npm") {
        return nativeSpawnSync(command, args, options);
      }
      assert.ok(typeof options.cwd === "string" && options.env);
      calls.push({ command, args, cwd: options.cwd });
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
        assert.equal(options.env.NODE_AUTH_TOKEN, bootstrap ? "bootstrap-fixture" : undefined);
        assert.equal(
          config,
          bootstrap ? "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n" : "",
        );
        if (bootstrap) {
          assert.equal(statSync(string(options.env.npm_config_userconfig)).mode & 0o777, 0o600);
        }
        assert.equal(args.join(" ").includes("bootstrap-fixture"), false);
        assert.equal(options.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, "fixture");
        if (args[0] === "whoami") {
          assert.equal(
            options.env.RUNNER_ENVIRONMENT,
            undefined,
            "runner context is only needed by final publish",
          );
          assert.deepEqual(args, ["whoami", "--registry=https://registry.npmjs.org/"]);
          value = guard === "account" ? "other-user\n" : "fitchmultz\n";
        } else {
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
          options.env.RUNNER_ENVIRONMENT,
          undefined,
          "runner context must not reach GitHub subprocesses",
        );

        assert.equal(readFileSync(string(options.env.npm_config_userconfig), "utf8"), "");
        const path = string(args[1]).replace(`repos/${f.repository}/`, "");
        assert.equal(options.env.GH_TOKEN, path === "git/refs" ? "tag-fixture" : "github-fixture");
        value = githubResponse(path, args);
        /** @param {string} pathName @param {string[]} commandArgs */
        function githubResponse(pathName, commandArgs) {
          if (/^(?:environments|actions)\//.test(pathName)) {
            return gates(pathName);
          }
          switch (pathName) {
            case `compare/${f.ref}...main`:
              return { status: guard === "main" ? "diverged" : "ahead" };
            case "releases?per_page=100":
              return recovery || guard === "release"
                ? [
                    [
                      {
                        tag_name: `v${f.version}`,
                        draft: true,
                        assets: [],
                        body:
                          guard === "release"
                            ? "Unrelated"
                            : `<!-- pi-npm-release: ${f.ref} ${f.candidate.integrity} -->`,
                      },
                    ],
                  ]
                : [[]];
            case `git/matching-refs/tags/v${f.version}`:
              return guard === "tag" || recovery
                ? [
                    {
                      ref: `refs/tags/v${f.version}`,
                      object: { type: "commit", sha: guard === "tag" ? "a".repeat(40) : f.ref },
                    },
                  ]
                : [];
            case "git/tags":
              return { sha: "c".repeat(40) };
            case "git/refs":
              return {};
            case "releases":
              return { tag_name: `v${f.version}`, draft: true, assets: [] };
            default:
              assert.equal(commandArgs[0], "release");
              return "";
          }
        }
        /** @param {string} endpoint */
        function gates(endpoint) {
          if (endpoint === "environments/npm") {
            return {
              deployment_branch_policy: { custom_branch_policies: guard !== "environment" },
            };
          } else if (endpoint === "environments/npm/deployment-branch-policies") {
            return { branch_policies: [{ name: "main", type: "branch" }] };
          } else if (endpoint.startsWith("actions/runs/")) {
            const attempt = Number(/\/attempts\/(\d+)\/jobs/.exec(endpoint)?.[1]);
            return [
              {
                jobs: qualificationJobs
                  ? qualificationJobs(attempt)
                  : [
                      {
                        name: "Release qualification",
                        run_id: f.environment.GITHUB_RUN_ID,
                        run_attempt: attempt,
                        head_sha: f.ref,
                        status: "completed",
                        conclusion: "success",
                        started_at: "2026-10-31T13:54:31Z",
                        completed_at: "2026-10-31T13:56:26Z",
                      },
                    ],
              },
            ];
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
  for (const mode of ["reused", "changed-candidate", "changed-job"]) {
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
      const boundary = publicationBoundary(subtest, f, {
        qualificationJobs: (attempt) => [
          {
            name: "Release qualification",
            run_id: 123,
            run_attempt: attempt,
            head_sha: f.ref,
            status: "completed",
            conclusion: "success",
            started_at: mode === "changed-job" && attempt === 3 ? "2026-10-31T16:19:50Z" : started,
            completed_at: completed,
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
        refused(
          result,
          mode === "changed-candidate" ? /different tarball/ : /did not reuse the qualified job/,
        );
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
      let elapsed = 0;
      subtest.mock.method(Date, "now", () => elapsed);
      subtest.mock.method(
        globalThis,
        "setTimeout",
        (/** @type {()=>void} */ callback, /** @type {number} */ delay) => {
          elapsed += delay;
          callback();
        },
      );
      const initial = f.metadata(mode === "recovery" ? f.version : "4.0.0");
      let packageRequests = 0;
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "bootstrap-fixture" },
        published: f.published,
        publishedStatus: () => (mode !== "metadata-only" && elapsed < 370_000 ? 404 : 200),
        status: () =>
          mode === "bootstrap" && (!boundary.published || elapsed < 380_000) ? 404 : 200,
        data: () => {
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
      subtest.mock.timers.enable({ apis: ["Date"], now: 0 });
      subtest.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
        subtest.mock.timers.tick(delay);
      });
      const timeout = new AbortController();
      if (kind === "exact-timeout-expiry") {
        subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
      }
      subtest.mock.method(
        globalThis,
        "setTimeout",
        (/** @type {()=>void} */ callback, /** @type {number} */ delay) => {
          subtest.mock.timers.tick(delay);
          callback();
        },
      );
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
            subtest.mock.timers.tick(900_000);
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
        network: /fixture network failure/,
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
      let elapsed = 0;
      subtest.mock.method(Date, "now", () => elapsed);
      subtest.mock.method(
        globalThis,
        "setTimeout",
        (/** @type {()=>void} */ callback, /** @type {number} */ delay) => {
          elapsed += delay;
          callback();
        },
      );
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
          return elapsed < 400_000 ? staged : f.metadata();
        },
      });
      if (mode === "plan" || mode === "preflight") {
        refused(result, /stable x.y.z/);
        assert.equal(elapsed, 0);
        assert.equal(
          boundary.calls.some(
            ({ command, args }) =>
              command === "npm" || args.includes("POST") || args[0] === "release",
          ),
          false,
        );
      } else {
        assert.equal(result.failed, false, result.errors);
        assert.equal(elapsed, 400_000);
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
