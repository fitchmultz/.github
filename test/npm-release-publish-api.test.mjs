import assert from "node:assert/strict";
import { basename, join } from "node:path";
import test from "node:test";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { releaseMarker, sourceMarker } from "../scripts/npm-release-core.mjs";
import {
  digestSha256,
  forkRef,
  invoke,
  refused,
  virtualClock,
} from "./fixtures/npm-release-fixture.mjs";
import {
  publicationBoundary,
  publicationFixture,
} from "./fixtures/npm-release-publication-fixture.mjs";

await test("publish captures exact GitHub API payloads, enforces asset idempotency/tamper, annotated tag safety, and token guards", async (t) => {
  await t.test("fresh publish payloads and markers", async (subtest) => {
    const f = publicationFixture(subtest);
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
    assert.equal(releasePayload["tag_name"], `v${f.version}`);
    assert.equal(releasePayload["draft"], true);
    assert.ok(string(releasePayload["body"]).includes(`\n${sourceMarker(f.ref)}\n`));
    assert.ok(
      string(releasePayload["body"]).includes(`\n${releaseMarker(f.ref, f.candidate.integrity)}\n`),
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
          const f = publicationFixture(caseTest);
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
      const f = publicationFixture(subtest);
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
      const f = publicationFixture(subtest);
      await subtest.test("missing RELEASE_TAG_TOKEN", async (caseTest) => {
        const boundary = publicationBoundary(caseTest, f);
        const result = await invoke(caseTest, f, "publish", {
          args: [...f.args, "--qualification", f.qualification],
          environment: {
            ...f.environment,
            RELEASE_TAG_TOKEN: undefined,
          },
          data: f.metadata("4.0.0"),
        });
        refused(result, /RELEASE_TAG_TOKEN/);
        assert.equal(
          boundary.calls.some(({ command, args }) => command === "npm" || args.includes("POST")),
          false,
          "must not publish or create a tag object without RELEASE_TAG_TOKEN",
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
    "registry 404 is rejected during publish even when ambient NPM_BOOTSTRAP_TOKEN is set",
    async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f);
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: { ...f.environment, NPM_BOOTSTRAP_TOKEN: "ambient-bootstrap-token" },
        status: 404,
        data: null,
      });
      refused(result, /Owned npm package metadata: HTTP 404/);
      assert.equal(
        boundary.calls.some(({ command, args }) => command === "npm" || args.includes("POST")),
        false,
      );
    },
  );

  await t.test(
    "checkRegistry rejects published version with wrong repository identity before writes",
    async (subtest) => {
      const f = publicationFixture(subtest);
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
      const f = publicationFixture(subtest);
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
      const f = publicationFixture(subtest);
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
      const f = publicationFixture(subtest);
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
      const f = publicationFixture(subtest);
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
