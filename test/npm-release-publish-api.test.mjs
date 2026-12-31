import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { releaseMarker, sourceMarker } from "../scripts/npm-release-core.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import { digestSha256, invoke, refused } from "./fixtures/npm-release-fixture.mjs";
import {
  publicationBoundary,
  publicationFixture,
} from "./fixtures/npm-release-publication-fixture.mjs";

await test("publish GitHub API, guards, asset idempotency, and tag dereference", async (suite) => {
  const f = publicationFixture(suite);

  await suite.test(
    "publish refuses registry, environment, branch, release, tag, and token guards before writes",
    async (t) => {
      /** @typedef {{ boundary?: import("./fixtures/npm-release-publication-fixture.mjs").BoundaryOptions, env?: NodeJS.ProcessEnv, status?: number, data?: ReturnType<typeof f.metadata> | null, pattern: RegExp, allowTagObject?: boolean }} GuardCase */
      const foreignMaintainer = f.metadata(f.version);
      foreignMaintainer.maintainers = [{ name: "someone-else" }];
      const wrongRepo = f.metadata("4.0.0");
      wrongRepo.versions[f.version] = {
        name: f.name,
        version: f.version,
        repository: { url: "https://github.com/other/pi-oracle.git" },
        dist: { integrity: f.candidate.integrity },
      };
      const wrongIntegrity = f.metadata(f.version);
      readRecord(wrongIntegrity.versions[f.version])["dist"] = { integrity: "sha512-other" };

      /** @type {Record<string, GuardCase>} */
      const cases = {
        "registry-404": {
          status: 404,
          data: null,
          pattern: /Owned npm package metadata: HTTP 404/,
        },
        "foreign-maintainer": { data: foreignMaintainer, pattern: /not maintained/ },
        "wrong-published-repo": { data: wrongRepo, pattern: /repository identity/ },
        "integrity-mismatch": { data: wrongIntegrity, pattern: /different bytes/ },
        "environment-custom-off": {
          boundary: { guard: "environment" },
          pattern: /restrict publication/,
        },
        "environment-protected-branches": {
          boundary: {
            environmentPolicy: { custom_branch_policies: true, protected_branches: true },
          },
          pattern: /arbitrary protected branches/,
        },
        "environment-total-count": {
          boundary: {
            branchPoliciesResponse: {
              total_count: 2,
              branch_policies: [{ name: "main", type: "branch" }],
            },
          },
          pattern: /branch policy count differs/,
        },
        "environment-extra-branch": {
          boundary: {
            branchPoliciesResponse: {
              total_count: 2,
              branch_policies: [
                { name: "main", type: "branch" },
                { name: "release/*", type: "branch" },
              ],
            },
          },
          pattern: /unexpected branch or tag/,
        },
        "main-diverged": { boundary: { guard: "main" }, pattern: /no longer an ancestor/ },
        "unrelated-release": { boundary: { guard: "release" }, pattern: /Existing GitHub release/ },
        "wrong-tag": { boundary: { guard: "tag" }, pattern: /different commit/ },
        "missing-gh-token": {
          env: { GH_TOKEN: undefined },
          pattern: /Publication requires GH_TOKEN/,
        },
        "missing-release-tag-token": {
          env: { RELEASE_TAG_TOKEN: undefined },
          pattern: /RELEASE_TAG_TOKEN/,
        },
        "invalid-created-tag-sha": {
          boundary: { createdTagSha: "not-a-sha" },
          pattern: /Created tag object SHA is invalid/,
          allowTagObject: true,
        },
      };

      for (const [label, spec] of Object.entries(cases)) {
        await t.test(label, async (subtest) => {
          const boundary = publicationBoundary(subtest, f, spec.boundary);
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `guard-${label}`) },
            "publish",
            {
              status: spec.status ?? 200,
              data: spec.data === undefined ? f.metadata("4.0.0") : spec.data,
              args: [...f.args, "--qualification", f.qualification],
              environment: { ...f.environment, ...spec.env },
            },
          );
          refused(result, spec.pattern);
          assert.equal(
            boundary.calls.some(({ command, args }) => command === "npm" && args[0] === "publish"),
            false,
          );
          if (spec.allowTagObject === true) {
            assert.equal(
              boundary.calls.some(({ args }) => args[1] === `repos/${f.repository}/git/refs`),
              false,
            );
          } else {
            assert.equal(
              boundary.calls.some(
                ({ command, args }) =>
                  command === "gh" && (args.includes("POST") || args[0] === "release"),
              ),
              false,
            );
          }
          for (const { cwd } of boundary.calls) {
            assert.equal(existsSync(cwd), false, "private publish root must be cleaned");
          }
        });
      }
    },
  );

  await suite.test(
    "fresh publish emits exact GitHub tag, ref, draft release markers, and four evidence uploads",
    async (t) => {
      const boundary = publicationBoundary(t, f);
      const result = await invoke(t, { ...f, output: join(f.root, "fresh-out") }, "publish", {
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
        string(releasePayload["body"]).includes(
          `\n${releaseMarker(f.ref, f.candidate.integrity)}\n`,
        ),
      );

      const uploads = boundary.calls.filter(
        ({ command, args }) => command === "gh" && args[0] === "release" && args[1] === "upload",
      );
      assert.equal(uploads.length, 4);
      assert.ok(uploads.some(({ args }) => string(args[3]).endsWith(f.candidate.filename)));
      assert.ok(uploads.some(({ args }) => string(args[3]).endsWith("verification-123-1.json")));
      assert.ok(uploads.some(({ args }) => string(args[3]).endsWith("qualification-123-1.json")));
      assert.ok(uploads.some(({ args }) => /fork-host-[a-f0-9]{64}\.tgz$/.test(string(args[3]))));
    },
  );

  await suite.test(
    "existing release asset idempotency skips matching assets and rejects tampered assets",
    async (t) => {
      for (const mode of /** @type {const} */ (["matching", "tampered"])) {
        await t.test(mode, async (subtest) => {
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
          const boundary = publicationBoundary(subtest, f, {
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
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `asset-${mode}`) },
            "publish",
            {
              args: [...f.args, "--qualification", f.qualification],
              environment: f.environment,
              data: f.metadata(),
              published: f.published,
            },
          );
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

  await suite.test(
    "annotated tag dereference follows valid chains and fails closed on bad SHA, cycle, or depth > 16",
    async (t) => {
      const tagA = "1".repeat(40);
      const tagB = "2".repeat(40);
      /** @type {Record<string, object>} */
      const deepChain = {};
      for (let i = 0; i < 18; i++) {
        deepChain[String(i).padStart(40, "0")] = {
          object: { type: "tag", sha: String(i + 1).padStart(40, "0") },
        };
      }

      await t.test("valid 2-hop chain", async (subtest) => {
        const boundary = publicationBoundary(subtest, f, {
          recovery: true,
          existingRefResponse: [
            { ref: `refs/tags/v${f.version}`, object: { type: "tag", sha: tagA } },
          ],
          tagObjects: {
            [tagA]: { object: { type: "tag", sha: tagB } },
            [tagB]: { object: { type: "commit", sha: f.ref } },
          },
        });
        const result = await invoke(
          subtest,
          { ...f, output: join(f.root, "tag-valid") },
          "publish",
          {
            args: [...f.args, "--qualification", f.qualification],
            environment: f.environment,
            data: f.metadata(),
            published: f.published,
          },
        );
        assert.equal(result.failed, false, result.errors);
        assert.equal(
          boundary.calls.some(({ args }) => args[1] === `repos/${f.repository}/git/tags`),
          false,
        );
      });

      for (const [label, sha, tagObjects, pattern] of /** @type {const} */ ([
        ["invalid tag SHA", "not-hex", {}, /Invalid annotated tag object SHA/],
        [
          "tag cycle",
          tagA,
          {
            [tagA]: { object: { type: "tag", sha: tagB } },
            [tagB]: { object: { type: "tag", sha: tagA } },
          },
          /depth limit or formed a cycle/,
        ],
        ["chain depth > 16", "0".repeat(40), deepChain, /depth limit or formed a cycle/],
      ])) {
        await t.test(label, async (subtest) => {
          publicationBoundary(subtest, f, {
            existingRefResponse: [{ ref: `refs/tags/v${f.version}`, object: { type: "tag", sha } }],
            tagObjects,
          });
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `tag-${label}`) },
            "publish",
            {
              args: [...f.args, "--qualification", f.qualification],
              environment: f.environment,
              data: f.metadata("4.0.0"),
            },
          );
          refused(result, pattern);
        });
      }
    },
  );
});
