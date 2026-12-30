import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { writeJson } from "../../scripts/json-io.mjs";
import { string } from "../../scripts/validation.mjs";
import {
  artifact,
  assertIsolatedTarEnv,
  fileSha256Hex,
  fixture,
  forkRef,
  versionCommit,
} from "./npm-release-fixture.mjs";

/** @typedef {import("./npm-release-fixture.mjs").Metadata} Metadata */

/** @param {import("node:test").TestContext} t */
export function publicationFixture(t) {
  const f = versionCommit(fixture(t));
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

/** @param {import("node:test").TestContext} t @param {ReturnType<typeof publicationFixture>} f @param {object[][]} pages @param {Record<string, string>} receipts */
export function selectBoundary(t, f, pages, receipts) {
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

/** @typedef {{guard?:string,recovery?:boolean,qualificationJobs?:(attempt:number)=>object[],qualificationPages?:(attempt:number)=>object[],existingRefResponse?:object[],tagObjects?:Record<string,object>,createdTagSha?:string,releaseListOverride?:object[][],environmentPolicy?:object,branchPoliciesResponse?:object}} BoundaryOptions */

/** @param {import("node:test").TestContext} t @param {ReturnType<typeof publicationFixture>} f @param {BoundaryOptions} [options] */
export function publicationBoundary(
  t,
  f,
  {
    guard,
    recovery = false,
    qualificationJobs,
    qualificationPages,
    existingRefResponse,
    tagObjects = {},
    createdTagSha = "c".repeat(40),
    releaseListOverride,
    environmentPolicy,
    branchPoliciesResponse,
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
        options.env["NPM_BOOTSTRAP_TOKEN"],
        undefined,
        "ambient bootstrap variable must never be inherited",
      );
      assert.equal(
        options.env["NPM_TOKEN"],
        undefined,
        "ambient credentials must never be inherited",
      );
      assert.equal(options.env["RELEASE_TAG_TOKEN"], undefined);
      assert.equal(options.env["AWS_SECRET_ACCESS_KEY"], undefined);
      assert.equal(readFileSync(string(options.env["npm_config_globalconfig"]), "utf8"), "");
      let value;
      if (command === "npm") {
        const config = readFileSync(string(options.env["npm_config_userconfig"]), "utf8");
        assert.equal(options.env["GH_TOKEN"], undefined);
        assert.equal(options.env["NODE_AUTH_TOKEN"], undefined);
        assert.equal(config, "");
        assert.equal(options.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"], "fixture");
        assert.equal(options.env["ACTIONS_ID_TOKEN_REQUEST_URL"], "https://example.invalid/oidc");
        assert.equal(options.env["RUNNER_ENVIRONMENT"], "github-hosted");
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
      } else {
        assert.equal(
          options.env["NODE_AUTH_TOKEN"],
          undefined,
          "GitHub subprocess must never receive npm credentials",
        );
        assert.equal(
          options.env["ACTIONS_ID_TOKEN_REQUEST_TOKEN"],
          undefined,
          "GitHub subprocess must never receive OIDC credentials",
        );
        assert.equal(
          options.env["ACTIONS_ID_TOKEN_REQUEST_URL"],
          undefined,
          "GitHub subprocess must never receive OIDC credentials",
        );
        assert.equal(
          options.env["RUNNER_ENVIRONMENT"],
          undefined,
          "runner context must not reach GitHub subprocesses",
        );
        assert.equal(options.timeout, args[0] === "api" ? 60_000 : 180_000);

        assert.equal(readFileSync(string(options.env["npm_config_userconfig"]), "utf8"), "");
        const path = string(args[1]).replace(`repos/${f.repository}/`, "");
        assert.equal(
          options.env["GH_TOKEN"],
          path === "git/refs" ? "tag-fixture" : "github-fixture",
        );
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
