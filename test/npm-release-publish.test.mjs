import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import fleet from "../fleet.json" with { type: "json" };
import { readObject } from "../scripts/json-io.mjs";
import { string } from "../scripts/validation.mjs";
import { invoke, refused, repository, virtualClock } from "./fixtures/npm-release-fixture.mjs";
import {
  publicationBoundary,
  publicationFixture,
} from "./fixtures/npm-release-publication-fixture.mjs";

await test("publish CLI enforces publicationInputs and fleet releaseQualification before artifact access", async (t) => {
  const ref = "a".repeat(40);
  const dummyContext = {
    root: "/nonexistent",
    source: "/nonexistent",
    ref,
    repository,
    name: "pi-oracle",
    version: "4.0.1",
    output: "/nonexistent/output",
  };
  const local = await invoke(t, dummyContext, "publish", {
    args: ["--artifact", "/does-not-exist", "--source-ref", ref],
  });
  refused(local, /only runs in GitHub Actions/);
  assert.deepEqual(local.requests, []);

  const qualified = fleet.find((item) => item.releaseQualification === true);
  assert.ok(qualified, "Expected at least one releaseQualification channel in fleet.json");
  const repo = `fitchmultz/${qualified.repo}`;
  const bypass = await invoke(
    t,
    { ...dummyContext, repository: repo, name: string(qualified.npmPackage) },
    "publish",
    {
      environment: {
        GITHUB_ACTIONS: "true",
        GITHUB_REF: "refs/heads/main",
        GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/npm-release.yml@refs/heads/main`,
      },
    },
  );
  refused(bypass, /requires its package-specific exact-candidate release qualification/);
  assert.deepEqual(bypass.requests, []);
});

await test("end-to-end publication flows", async (suite) => {
  const f = publicationFixture(suite);

  await suite.test(
    "failed-job rerun publishes only the reused qualified job and aborts before environment or registry checks on drift",
    async (t) => {
      const evidence = join(f.root, "qualification");
      const qualified = await invoke(t, { ...f, output: join(f.root, "qualify-out") }, "qualify", {
        args: [...f.args, "--output", evidence],
        environment: f.environment,
      });
      assert.equal(qualified.failed, false, qualified.errors);
      const receiptPath = join(evidence, "qualification.json");
      assert.deepEqual(readObject(receiptPath), readObject(f.qualification));

      for (const mode of /** @type {const} */ (["reused", "changed-job"])) {
        await t.test(mode, async (subtest) => {
          const boundary = publicationBoundary(subtest, f, {
            qualificationJobs: (attempt) => [
              {
                name: "Release qualification",
                run_id: 123,
                run_attempt: attempt,
                head_sha: f.ref,
                status: "completed",
                conclusion: "success",
                runner_id: 77,
                runner_name: "GitHub Actions 77",
                started_at:
                  mode === "changed-job" && attempt === 3
                    ? "2026-10-31T16:19:50Z"
                    : "2026-10-31T13:54:31Z",
                completed_at:
                  mode === "changed-job" && attempt === 3
                    ? "2026-10-31T16:21:00Z"
                    : "2026-10-31T13:56:26Z",
              },
            ],
          });
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `rerun-${mode}`) },
            "publish",
            {
              args: [...f.args, "--qualification", receiptPath],
              environment: { ...f.environment, GITHUB_RUN_ATTEMPT: "3" },
              data: () => (boundary.published ? f.metadata() : f.metadata("4.0.0")),
              published: f.published,
            },
          );
          if (mode === "reused") {
            assert.equal(result.failed, false, result.errors);
            assert.equal(
              boundary.calls.filter(
                ({ command, args }) => command === "npm" && args[0] === "publish",
              ).length,
              1,
            );
          } else {
            refused(result, /did not reuse the qualified job/);
            assert.deepEqual(result.requests, []);
            assert.ok(
              boundary.calls.every(
                ({ command, args }) =>
                  command === "gh" && args[1]?.includes("/actions/runs/") === true,
              ),
            );
          }
        });
      }
    },
  );

  await suite.test(
    "publication uses OIDC only, strips ambient tokens, and supports fresh publish and exact-source recovery",
    async (t) => {
      for (const mode of /** @type {const} */ (["existing", "recovery"])) {
        await t.test(mode, async (subtest) => {
          const boundary = publicationBoundary(subtest, f, { recovery: mode === "recovery" });
          const initial = f.metadata(mode === "existing" ? "4.0.0" : f.version);
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `oidc-${mode}`) },
            "publish",
            {
              args: [...f.args, "--qualification", f.qualification],
              environment: {
                ...f.environment,
                NODE_AUTH_TOKEN: "ambient-untrusted",
                NPM_TOKEN: "ambient-untrusted",
              },
              data: () => (boundary.published ? f.metadata() : initial),
              published: f.published,
            },
          );
          assert.equal(result.failed, false, result.errors);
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
    },
  );

  await suite.test(
    "publish waits for registry propagation before publishing the draft and keeps the draft unpublished on visibility failure",
    async (t) => {
      for (const mode of /** @type {const} */ (["propagated", "failed"])) {
        await t.test(mode, async (subtest) => {
          const boundary = publicationBoundary(subtest, f);
          virtualClock(subtest);
          let packageRequests = 0;
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `vis-${mode}`) },
            "publish",
            {
              args: [...f.args, "--qualification", f.qualification],
              environment: f.environment,
              published: f.published,
              publishedStatus: () => {
                if (mode === "failed") {
                  return 403;
                }
                return Date.now() < 370_000 ? 404 : 200;
              },
              data: () =>
                ++packageRequests === 1 || Date.now() < 380_000
                  ? f.metadata("4.0.0")
                  : f.metadata(),
            },
          );
          assert.equal(
            boundary.calls.filter(({ command, args }) => command === "npm" && args[0] === "publish")
              .length,
            1,
          );
          if (mode === "propagated") {
            assert.equal(result.failed, false, result.errors);
            assert.ok(Date.now() >= 380_000);
            assert.equal(
              boundary.calls.filter(
                ({ command, args }) => command === "gh" && args.includes("--draft=false"),
              ).length,
              1,
            );
          } else {
            refused(result, /HTTP 403/);
            assert.equal(
              boundary.calls.some(({ args }) => args.includes("--draft=false")),
              false,
            );
          }
          for (const { cwd } of boundary.calls) {
            assert.equal(existsSync(cwd), false);
          }
        });
      }
    },
  );
});
