import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import fleet from "../fleet.json" with { type: "json" };
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import {
  fixture,
  forkRef,
  invoke,
  refused,
  repository,
  virtualClock,
} from "./fixtures/npm-release-fixture.mjs";
import {
  publicationBoundary,
  publicationFixture,
} from "./fixtures/npm-release-publication-fixture.mjs";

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
      const f = publicationFixture(subtest);
      const evidence = join(f.root, "qualification");
      const qualified = await invoke(subtest, f, "qualify", {
        args: [...f.args, "--output", evidence],
        environment: f.environment,
      });
      assert.equal(qualified.failed, false, qualified.errors);
      const receiptPath = join(evidence, "qualification.json");
      const receipt = readObject(receiptPath);
      assert.equal(receipt["sha256"], f.candidate.sha256);
      assert.equal(receipt["head"], f.ref);
      assert.equal(receipt["run_id"], "123");
      assert.equal(receipt["run_attempt"], "1");
      if (mode === "changed-candidate") {
        receipt["sha256"] = "0".repeat(64);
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

await test("publication rejects registry 404 and all guards before any GitHub release writes", async (t) => {
  for (const guard of /** @type {const} */ ([
    "registry-404",
    "environment",
    "main",
    "release",
    "tag",
  ])) {
    await t.test(guard, async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f, { guard });
      const result = await invoke(subtest, f, "publish", {
        status: guard === "registry-404" ? 404 : 200,
        data: guard === "registry-404" ? null : f.metadata("4.0.0"),
        args: [...f.args, "--qualification", f.qualification],
        environment: f.environment,
      });
      const reasons = {
        "registry-404": /Owned npm package metadata: HTTP 404/,
        environment: /restrict publication/,
        main: /no longer an ancestor/,
        release: /Existing GitHub release/,
        tag: /different commit/,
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

await test("publication uses OIDC only, ignores ambient tokens, and blocks foreign or mismatched registry bytes", async (t) => {
  for (const mode of /** @type {const} */ (["existing", "recovery", "foreign", "integrity"])) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f, {
        recovery: mode === "recovery",
      });
      const initial = f.metadata(mode === "existing" ? "4.0.0" : f.version);
      if (mode === "foreign") {
        initial.maintainers = [{ name: "someone-else" }];
      }
      if (mode === "integrity") {
        readRecord(initial.versions[f.version])["dist"] = { integrity: "sha512-other" };
      }
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: {
          ...f.environment,
          NPM_BOOTSTRAP_TOKEN: "ambient-untrusted",
          NODE_AUTH_TOKEN: "ambient-untrusted",
          NPM_TOKEN: "ambient-untrusted",
        },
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
  for (const mode of /** @type {const} */ ([
    "existing",
    "recovery",
    "metadata-only",
    "metadata-404",
  ])) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest);
      const boundary = publicationBoundary(subtest, f, {
        recovery: mode === "recovery",
      });
      virtualClock(subtest);
      const initial = f.metadata(mode === "recovery" ? f.version : "4.0.0");
      let packageRequests = 0;
      const result = await invoke(subtest, f, "publish", {
        args: [...f.args, "--qualification", f.qualification],
        environment: f.environment,
        published: f.published,
        publishedStatus: () => (mode !== "metadata-only" && Date.now() < 370_000 ? 404 : 200),
        status: () =>
          mode === "metadata-404" && boundary.published && Date.now() < 380_000 ? 404 : 200,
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
      if (mode === "metadata-404") {
        assert.ok(
          result.logs.some((line) => line.includes("package metadata HTTP 404")),
          "wait logs identify transient post-publish metadata 404",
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

await test("post-publication verification fails closed on HTTP, identity, integrity, staging tags, and shared visibility expiry", async (t) => {
  // These failure paths never mutate the retained artifacts. Share only those bytes, not publication state.
  const f = publicationFixture(t);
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
    "staging-tag",
  ])) {
    await t.test(kind, async (subtest) => {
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
            readRecord(data.versions[f.version])["dist"] = { integrity: "sha512-other" };
          }
          if (kind === "staging-tag") {
            data["dist-tags"].latest = "0.0.0-stage";
            data.versions["0.0.0-stage"] = { name: f.name, version: "0.0.0-stage", stub: true };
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
        "staging-tag": /stable x\.y\.z/,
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
        assert.match(
          string(result.logs.at(-1)),
          kind === "exact-expiry" ? /exact version HTTP 404/ : /package version entry missing/,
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
          ["maintainer", "metadata-integrity", "staging-tag"].includes(kind) ? 2 : 1,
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
