import assert from "node:assert/strict";
import childProcess from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import test from "node:test";
import fleet from "../fleet.json" with { type: "json" };
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { codingAgent } from "../scripts/npm-registry.mjs";
import { releaseEvidence } from "../scripts/npm-release-evidence.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { scopedEnvironment } from "./fixtures/environment.mjs";
import {
  assertIsolatedTarEnv,
  fileSha256Hex,
  fleetEntry,
  forkRef,
  gnuTarPath,
  invoke,
  refused,
  repository,
} from "./fixtures/npm-release-fixture.mjs";
import { publicationFixture } from "./fixtures/npm-release-publication-fixture.mjs";

await test("publicationInputs enforces Actions caller, OIDC, run identity, fleet qualification, and frozen host inputs", () => {
  const ref = "a".repeat(40);
  const baseEnv = {
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: repository,
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/npm-release.yml@refs/heads/main`,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
  };
  const baseValues = {
    artifact: "/tmp/artifact",
    fork: "/tmp/fork",
    "source-ref": ref,
    "release-source": ref,
    "official-version": "9.8.7",
    "fork-ref": forkRef,
    qualification: "/tmp/qualification.json",
  };

  /** @type {readonly [Record<string, string | undefined>, Record<string, string | null>, RegExp][]} */
  const cases = [
    [{ GITHUB_ACTIONS: undefined }, {}, /only runs in GitHub Actions/],
    [{ GITHUB_REF: "refs/heads/feature" }, {}, /only runs from main/],
    [{ GITHUB_REPOSITORY: "fitchmultz/other" }, {}, /Caller repository differs/],
    [
      { GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/other.yml@refs/heads/main` },
      {},
      /Unexpected trusted publisher caller/,
    ],
    [{ ACTIONS_ID_TOKEN_REQUEST_TOKEN: undefined }, {}, /OIDC permission is missing/],
    [{ GITHUB_RUN_ID: "0" }, {}, /Missing GitHub run identity/],
    [{ GITHUB_RUN_ATTEMPT: "01" }, {}, /Missing GitHub run attempt/],
    [{}, { "source-ref": "not-hex" }, /publish requires exact --source-ref/],
    [{}, { "release-source": "not-hex" }, /publish requires exact --release-source/],
    [{}, { "official-version": null }, /publish requires exact --official-version/],
    [{}, { "official-version": "latest" }, /publish requires exact --official-version/],
    [{}, { "fork-ref": "main" }, /publish requires exact --fork-ref/],
  ];
  for (const [envOverrides, valueOverrides, pattern] of cases) {
    /** @type {Record<string, string>} */
    const values = { ...baseValues };
    for (const [key, value] of Object.entries(valueOverrides)) {
      if (value === null) {
        delete values[key];
      } else {
        values[key] = value;
      }
    }
    using _environment = scopedEnvironment({ ...baseEnv, ...envOverrides });
    assert.throws(
      () => releaseEvidence(repository, fleetEntry, values).publicationInputs(),
      pattern,
    );
  }

  const qualifiedChannels = fleet.filter((item) => item.releaseQualification === true);
  assert.ok(qualifiedChannels.length > 0);
  const { qualification: _omitted, ...withoutQualification } = baseValues;
  for (const item of qualifiedChannels) {
    const repo = `fitchmultz/${item.repo}`;
    using _environment = scopedEnvironment({
      ...baseEnv,
      GITHUB_REPOSITORY: repo,
      GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/npm-release.yml@refs/heads/main`,
    });
    assert.throws(
      () => releaseEvidence(repo, item, withoutQualification).publicationInputs(),
      /requires its package-specific exact-candidate release qualification/,
      repo,
    );
  }
});

await test("artifact verification and qualification", async (suite) => {
  const f = publicationFixture(suite);
  const evidence = releaseEvidence(f.repository, fleetEntry, {
    "source-ref": f.ref,
    "release-source": f.ref,
  });
  const env = { ...process.env, PATH: gnuTarPath() };

  await suite.test(
    "verify CLI rejects checksum, commit, manifest, and flag mismatches before network access",
    async (t) => {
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
          return nativeSpawnSync(command, args, options);
        },
      );
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });

      for (const [kind, pattern] of /** @type {const} */ ([
        ["bytes", /checksum changed/],
        ["commit", /different source commit/],
        ["version", /4\.0\.1.*4\.0\.2/s],
      ])) {
        const directory = join(f.root, `cli-verify-${kind}`);
        cpSync(f.directory, directory, { recursive: true });
        const candidate = structuredClone(f.candidate);
        if (kind === "bytes") {
          appendFileSync(join(directory, candidate.filename), "corruption");
        } else if (kind === "commit") {
          candidate.source = "a".repeat(40);
        } else {
          candidate.version = "4.0.2";
        }
        writeJson(join(directory, "release.json"), candidate);
        writeFileSync(join(directory, "release-notes.md"), `${candidate.notes}\n`);
        const result = await invoke(
          t,
          { ...f, output: join(f.root, `cli-out-${kind}`) },
          "verify",
          {
            environment: { AWS_SECRET_ACCESS_KEY: "ambient-secret" },
            args: ["--artifact", directory, "--source-ref", f.ref, "--release-source", f.ref],
          },
        );
        refused(result, pattern);
        assert.deepEqual(result.requests, []);
      }

      for (const [extraArgs, reason] of /** @type {const} */ ([
        [["--artifact", f.directory, "--source-ref", f.ref], /requires exact --release-source/],
        [
          [...f.args, "--official-version", "9.8.8"],
          /Official artifact differs from this run's resolved host/,
        ],
        [
          [...f.args, "--fork-ref", "a".repeat(40)],
          /Fork artifact differs from this run's resolved host/,
        ],
        [[...f.args, "--official-version", ""], /stable x\.y\.z/],
        [[...f.args, "--fork-ref", ""], /verify requires exact --fork-ref/],
      ])) {
        const result = await invoke(
          t,
          { ...f, output: join(f.root, "verify-flag-out") },
          "verify",
          {
            args: [...extraArgs],
          },
        );
        refused(result, reason);
        assert.deepEqual(result.requests, []);
      }
    },
  );

  await suite.test(
    "verifyArtifact rejects tampered notes, integrity, releaseSource, filenames, symlinks, and malformed hosts",
    () => {
      let seq = 0;
      /**
       * @param {string} label
       * @param {(candidate: typeof f.candidate) => void} mutate
       * @param {RegExp} pattern
       * @param {string} [notesOverride]
       */
      const expectInvalid = (label, mutate, pattern, notesOverride) => {
        const dir = join(f.root, `tamper-${String(++seq)}-${label}`);
        cpSync(f.directory, dir, { recursive: true });
        const candidate = structuredClone(f.candidate);
        mutate(candidate);
        writeJson(join(dir, "release.json"), candidate);
        writeFileSync(join(dir, "release-notes.md"), notesOverride ?? `${candidate.notes}\n`);
        assert.throws(() => evidence.verifyArtifact(dir, env), pattern, label);
      };

      expectInvalid(
        "notes-mismatch",
        () => {},
        /Release notes differ from the candidate/,
        "Tampered\n",
      );
      expectInvalid(
        "empty-notes",
        (c) => {
          c.notes = "   ";
        },
        /empty or untrimmed/,
        "\n",
      );
      expectInvalid(
        "untrimmed-notes",
        (c) => {
          c.notes = " lead";
        },
        /empty or untrimmed/,
        "lead\n",
      );
      expectInvalid(
        "sha512-mismatch",
        (c) => {
          c.integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
        },
        /tarball integrity changed/,
      );
      expectInvalid(
        "missing-release-source",
        (c) => {
          delete (/** @type {Record<string,unknown>} */ (c)["releaseSource"]);
        },
        /missing a valid release source/,
      );
      expectInvalid(
        "invalid-release-source",
        (c) => {
          c.releaseSource = "not-a-sha";
        },
        /invalid release source/,
      );
      expectInvalid(
        "wrong-release-source",
        (c) => {
          c.releaseSource = "9".repeat(40);
        },
        /different release source/,
      );

      for (const badName of [
        "-evil.tgz",
        ".hidden.tgz",
        "sub/pkg.tgz",
        "pkg-*.tgz",
        "pkg\n.tgz",
        "release.json",
      ]) {
        expectInvalid(
          "filename",
          (c) => {
            c.filename = badName;
          },
          /Invalid release filename/,
        );
      }

      for (const [target, pattern] of /** @type {const} */ ([
        [f.candidate.filename, /must be a regular file/],
        ["release.json", /Release receipt must be a regular file/],
        ["release-notes.md", /Release notes must be a regular file/],
      ])) {
        const dir = join(f.root, `symlink-${String(++seq)}`);
        cpSync(f.directory, dir, { recursive: true });
        const path = join(dir, target);
        const external = join(f.root, `ext-${String(seq)}-${basename(target)}`);
        copyFileSync(path, external);
        rmSync(path);
        symlinkSync(external, path);
        assert.throws(() => evidence.verifyArtifact(dir, env), pattern, target);
      }

      /** @type {readonly [string, (c: typeof f.candidate) => void, RegExp][]} */
      const hostCases = [
        [
          "missing-flavor",
          (c) => {
            delete (/** @type {Record<string,unknown>} */ (c.hosts)["fork"]);
          },
          /Missing fork artifact verification/,
        ],
        [
          "empty-fork-version",
          (c) => {
            c.hosts.fork.version = "";
            c.hosts.fork.observation.version = "";
          },
          /Missing fork host version/,
        ],
        [
          "missing-runtime-lock",
          (c) => {
            delete (/** @type {Record<string,unknown>} */ (c.hosts.official)["runtimeLockSha256"]);
          },
          /Missing official runtimeLockSha256/,
        ],
        [
          "cohort-array",
          (c) => {
            /** @type {Record<string,unknown>} */ (c.hosts.official)["cohort"] = ["9.8.7"];
          },
          /Missing official host identity/,
        ],
        [
          "cohort-empty-value",
          (c) => {
            /** @type {Record<string,unknown>} */ (c.hosts.official)["cohort"] = {
              [codingAgent]: "",
            };
          },
          /Missing official host identity/,
        ],
        [
          "typebox-non-string",
          (c) => {
            /** @type {Record<string,unknown>} */ (c.hosts.official)["companions"] = {
              typebox: true,
            };
          },
          /Missing official host identity/,
        ],
        [
          "provenance-non-record",
          (c) => {
            /** @type {Record<string,unknown>} */ (c.hosts.official)["provenance"] = true;
          },
          /Missing official host identity/,
        ],
        [
          "observation-mismatch",
          (c) => {
            c.hosts.official.observation = {
              ...c.hosts.official.observation,
              cliSha256: "0".repeat(64),
            };
          },
          /consumer used a different cliSha256/,
        ],
        [
          "fork-ref-invalid",
          (c) => {
            readRecord(c.hosts.fork.provenance)["ref"] = "main";
          },
          /Missing exact fork host identity/,
        ],
        [
          "official-leading-zero",
          (c) => {
            c.hosts.official.version = "09.8.7";
            c.hosts.official.observation = { ...c.hosts.official.observation, version: "09.8.7" };
            c.hosts.official.provenance = { ...c.hosts.official.provenance, version: "09.8.7" };
          },
          /Missing exact official host identity/,
        ],
        [
          "official-provenance-version",
          (c) => {
            readRecord(c.hosts.official.provenance)["version"] = "9.8.8";
          },
          /Official host provenance differs/,
        ],
        [
          "official-cohort-mismatch",
          (c) => {
            readRecord(c.hosts.official.provenance)["cohort"] = { [codingAgent]: "9.8.8" };
          },
          /Official host cohort differs/,
        ],
      ];
      for (const [label, mutate, pattern] of hostCases) {
        expectInvalid(label, mutate, pattern);
      }
    },
  );

  await suite.test(
    "qualify writes a run-bound receipt and rejects a mismatched fork artifact",
    async (t) => {
      const qualified = join(f.root, "qualified");
      const args = [...f.args, "--output", qualified];
      const environment = { ...f.environment, GH_TOKEN: "\nmalformed" };
      const result = await invoke(t, { ...f, output: join(f.root, "qualify-ok") }, "qualify", {
        args,
        environment,
      });
      assert.equal(result.failed, false, result.errors);
      assert.deepEqual(
        readObject(join(qualified, "qualification.json")),
        readObject(f.qualification),
      );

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
      const mismatch = await invoke(t, { ...f, output: join(f.root, "qualify-bad") }, "qualify", {
        args: [...args, "--fork", wrongFork, "--output", rejected],
        environment,
      });
      refused(mismatch, /Fork artifact differs from the qualified host/);
      assert.equal(existsSync(rejected), false);
    },
  );

  await suite.test(
    "verifyQualification validates receipt fields, GitHub job evidence, pagination counts, and rerun reuse",
    () => {
      const candidate = evidence.verifyArtifact(f.directory, env);
      const baseJob = {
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
      };
      /** @param {(attempt: number) => object[]} pagesForAttempt */
      const fakeGh = (pagesForAttempt) => (/** @type {string[]} */ args) =>
        JSON.stringify(
          pagesForAttempt(Number(/\/attempts\/(\d+)\/jobs/.exec(string(args[1]))?.[1])),
        );

      /** @type {readonly [string, RegExp, { receipt?: object, job?: object, pages?: (job: object) => object[] }][]} */
      const singleAttemptCases = [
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

      {
        using _firstAttempt = scopedEnvironment({ GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" });
        for (const [mode, reason, { receipt, job, pages }] of singleAttemptCases) {
          const receiptPath = receipt ? join(f.root, `qual-${mode}.json`) : f.qualification;
          if (receipt) {
            writeJson(receiptPath, { ...readObject(f.qualification), ...receipt });
          }
          const jobRecord = { ...baseJob, ...job };
          const gh = fakeGh(() => pages?.(jobRecord) ?? [{ total_count: 1, jobs: [jobRecord] }]);
          assert.throws(
            () => evidence.verifyQualification(receiptPath, candidate, gh),
            reason,
            mode,
          );
        }
      }
      {
        using _rerun = scopedEnvironment({ GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "3" });
        evidence.verifyQualification(
          f.qualification,
          candidate,
          fakeGh((attempt) => [{ total_count: 1, jobs: [{ ...baseJob, run_attempt: attempt }] }]),
        );
        /** @type {readonly [string, (attempt: number) => Record<string, unknown>, RegExp][]} */
        const rerunFailures = [
          [
            "changed-job",
            (a) =>
              a === 3
                ? { started_at: "2026-10-31T16:19:50Z", completed_at: "2026-10-31T16:21:00Z" }
                : {},
            /did not reuse the qualified job/,
          ],
          [
            "changed-runner-id",
            (a) => (a === 3 ? { runner_id: 88 } : {}),
            /did not reuse the qualified job/,
          ],
          [
            "changed-runner-name",
            (a) => (a === 3 ? { runner_name: "GitHub Actions 88" } : {}),
            /did not reuse the qualified job/,
          ],
          [
            "missing-runner-identity",
            () => ({ runner_id: undefined, runner_name: undefined }),
            /no runner identity/,
          ],
          [
            "null-runner-identity",
            () => ({ runner_id: null, runner_name: null }),
            /no runner identity/,
          ],
        ];
        for (const [mode, overrides, reason] of rerunFailures) {
          const gh = fakeGh((attempt) => [
            { total_count: 1, jobs: [{ ...baseJob, run_attempt: attempt, ...overrides(attempt) }] },
          ]);
          assert.throws(
            () => evidence.verifyQualification(f.qualification, candidate, gh),
            reason,
            mode,
          );
        }
      }
    },
  );
});
