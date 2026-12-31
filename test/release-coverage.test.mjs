import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseCoverage } from "../scripts/release-coverage.mjs";
import {
  commitTree,
  covered,
  createBump,
  createCoverageRepo,
  fullPage,
  reasons,
  uncovered,
  unused,
} from "./fixtures/release-coverage-fixture.mjs";

await test("releaseCoverage", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-release-coverage-unit-"));
  const repo = createCoverageRepo(root.path);
  const base = createBump(repo);
  const runQuery = base.runPath();

  /** @param {Parameters<typeof releaseCoverage>[0]} plan @param {Parameters<typeof releaseCoverage>[1]} api @param {Parameters<typeof releaseCoverage>[2]} receiptFor @param {Awaited<ReturnType<typeof releaseCoverage>>} expected @param {string} [message] */
  const check = async (plan, api, receiptFor, expected, message) => {
    assert.deepEqual(await releaseCoverage(plan, api, receiptFor), expected, message);
  };

  await t.test(
    "reuses immediate parent tree, superset fleet lanes, and async lookups",
    async () => {
      const { plan, parent, receipt, api } = base;
      await check(
        plan,
        api,
        () => ({
          ...receipt,
          prBase: parent,
          lanes: [...receipt.lanes, { os: "macos-latest", host: "official", node: "26" }],
        }),
        covered,
      );
      await check(
        plan,
        async (path) => api(path),
        async () => receipt,
        covered,
      );
    },
  );

  await t.test(
    "supports custom workflow, projected caller lanes, extra inputs, and empty defaults",
    async () => {
      const { plan, receipt, api, workflow } = createBump(repo);
      await check(
        { ...plan, workflowPath: "", extraJson: "", receiptName: "", requiredLanes: "" },
        api,
        () => receipt,
        covered,
      );
      workflow.path = ".github/workflows/ci.yaml";
      plan.workflowPath = workflow.path;
      const lane = { os: "macos-latest", host: "fork", node: "26" };
      receipt.lanes = [lane];
      plan.requiredLanes = JSON.stringify([{ ...lane, label: "Mac fork" }]);
      receipt.extra = { editorRef: "f".repeat(40) };
      plan.extraJson = JSON.stringify(receipt.extra);
      await check(plan, api, () => receipt, covered);
      lane.node = "22";
      await check(plan, api, () => receipt, uncovered(`${reasons.mismatch}lanes`));
    },
  );

  await t.test("reports invalid or mismatched receipt fields in sorted order", async () => {
    const { plan, receipt, api } = base;
    const other = "e".repeat(40);
    /** @type {Array<[string, Record<string, unknown>]>} */
    const cases = [
      [
        "automationRef, extra, forkRef, officialVersion, prBase, prHead, testedSha, testedTree",
        {
          testedSha: "short",
          prBase: other.toUpperCase(),
          testedTree: other,
          prHead: other,
          officialVersion: "1.10.1",
          forkRef: other,
          automationRef: other,
          extra: { editorRef: other },
        },
      ],
      ["lanes", { lanes: receipt.lanes.slice(1) }],
      ["lanes", { lanes: receipt.lanes.map((lane) => ({ ...lane, label: "extra" })) }],
      ["lanes", { lanes: { first: receipt.lanes[0] } }],
      ["lanes", { lanes: [...receipt.lanes, { node: 26 }] }],
      ["lanes, prBase", { lanes: [], prBase: undefined }],
    ];
    for (const [fields, patch] of cases) {
      await check(
        plan,
        api,
        () => ({ ...receipt, ...patch }),
        uncovered(`${reasons.mismatch}${fields}`),
        fields,
      );
    }
    await check(plan, api, () => null, uncovered(`${reasons.mismatch}receipt`));
  });

  await t.test("falls back past failed artifact lookups and reports when all fail", async () => {
    const { plan, receipt, api, workflow } = base;
    await check(
      plan,
      (path) =>
        path === runQuery ? { workflow_runs: [{ ...workflow, id: 1 }, workflow] } : api(path),
      (id) => {
        if (id === 1) {
          throw new Error("Expired artifact");
        }
        return receipt;
      },
      covered,
    );
    await check(
      plan,
      api,
      () => {
        throw new Error("Missing artifact");
      },
      uncovered(reasons.missingArtifact),
    );
  });

  await t.test(
    "filters run identity and merged main PRs, accepting case-insensitive repo",
    async () => {
      const { plan, receipt, api, workflow, pullPath, pull } = base;
      const badRuns = [
        { event: "push" },
        { path: ".github/workflows/other.yml" },
        { head_sha: "a".repeat(40) },
        { status: "in_progress" },
        { conclusion: "failure" },
        { id: 0 },
        { id: "2" },
        { id: 1.5 },
      ].map((patch) => Object.assign({}, workflow, patch));
      await check(
        plan,
        (path) => (path === runQuery ? { workflow_runs: badRuns } : api(path)),
        unused,
        uncovered(reasons.noRun),
      );

      const badPulls = [
        { merged_at: null },
        { base: { ...pull.base, ref: "next" } },
        { base: { ref: "main", repo: null } },
        { base: { ...pull.base, repo: { full_name: "fitchmultz/other" } } },
        { merge_commit_sha: plan.releaseSource },
        { head: { sha: "not-a-sha" } },
      ].map((patch) => Object.assign({}, pull, patch));
      await check(
        plan,
        (path) => (path === pullPath ? badPulls : api(path)),
        unused,
        uncovered(reasons.noPr),
      );

      const upperRepo = { full_name: plan.repository.toUpperCase() };
      await check(
        plan,
        (path) =>
          path === pullPath ? [{ ...pull, base: { ...pull.base, repo: upperRepo } }] : api(path),
        () => receipt,
        covered,
      );
    },
  );

  await t.test(
    "paginates PRs, deduplicates heads, and treats 10 full pages as truncated",
    async (sub) => {
      const { plan, receipt, api, pullPath, pull, runPath, workflow } = base;
      const firstHead = "e".repeat(40);
      const firstPull = { ...pull, head: { sha: firstHead } };
      let firstHeadQueries = 0;
      await check(
        plan,
        (path) => {
          if (path === pullPath) {
            return [firstPull, ...fullPage.slice(1)];
          }
          if (path === `${pullPath}&page=2`) {
            return [firstPull, pull];
          }
          if (path === runPath(firstHead)) {
            firstHeadQueries++;
            return { workflow_runs: [{ ...workflow, id: 1, head_sha: firstHead }] };
          }
          return api(path);
        },
        (id) =>
          id === 1 ? { ...receipt, prHead: firstHead, testedTree: "f".repeat(40) } : receipt,
        covered,
      );
      assert.equal(firstHeadQueries, 1);

      for (const { firstPage, findRun, expected } of [
        { firstPage: fullPage, findRun: false, expected: uncovered(reasons.truncatedPulls) },
        {
          firstPage: [pull, ...fullPage.slice(1)],
          findRun: false,
          expected: uncovered(reasons.truncatedPulls),
        },
        { firstPage: [pull, ...fullPage.slice(1)], findRun: true, expected: covered },
      ]) {
        const queries = sub.mock.fn((/** @type {string} */ path) => {
          if (path === pullPath) {
            return firstPage;
          }
          if (path.startsWith(`${pullPath}&page=`)) {
            return fullPage;
          }
          return path === runQuery && !findRun ? { workflow_runs: [] } : api(path);
        });
        await check(plan, queries, () => receipt, expected);
        assert.equal(
          queries.mock.calls.filter(({ arguments: [path] }) => path.startsWith(pullPath)).length,
          10,
        );
      }
    },
  );

  await t.test(
    "paginates workflow runs, enforces 1000-entry boundary, failure precedence, and total_count validation",
    async () => {
      const { plan, receipt, api, workflow } = base;
      await check(
        plan,
        (path) => {
          if (path === runQuery) {
            return { total_count: 101, workflow_runs: fullPage };
          }
          if (path === `${runQuery}&page=2`) {
            return { total_count: 101, workflow_runs: [workflow] };
          }
          return api(path);
        },
        () => receipt,
        covered,
      );

      for (const { total_count, reason } of [
        { total_count: undefined, reason: reasons.truncatedRuns },
        { total_count: 1000, reason: reasons.noRun },
        { total_count: 1001, reason: reasons.truncatedRuns },
      ]) {
        let pages = 0;
        const page = {
          workflow_runs: fullPage,
          ...(total_count === undefined ? {} : { total_count }),
        };
        await check(
          plan,
          (path) => {
            if (!path.startsWith(runQuery)) {
              return api(path);
            }
            pages++;
            return page;
          },
          unused,
          uncovered(reason),
          `total_count: ${String(total_count)}`,
        );
        assert.equal(pages, 10);
      }

      await check(
        plan,
        (path) => (path === runQuery ? { total_count: 9, workflow_runs: [] } : api(path)),
        unused,
        uncovered(reasons.truncatedRuns),
      );

      for (const { total_count, reason } of [
        { total_count: 3, reason: reasons.truncatedRuns },
        { total_count: 2, reason: `${reasons.mismatch}testedTree` },
      ]) {
        await check(
          plan,
          (path) =>
            path === runQuery
              ? { total_count, workflow_runs: [{ ...workflow, id: 1 }, workflow] }
              : api(path),
          (id) => {
            if (id === 1) {
              throw new Error("Artifact expired");
            }
            return { ...receipt, testedTree: "f".repeat(40) };
          },
          uncovered(reason),
        );
      }

      await check(
        plan,
        (path) => (path === runQuery ? { total_count: -1, workflow_runs: [] } : api(path)),
        unused,
        uncovered(reasons.inspectError),
      );
    },
  );

  await t.test("rejects invalid inputs before querying evidence", async (sub) => {
    const { plan } = base;
    const api = sub.mock.fn(unused);
    for (const patch of [
      { source: "" },
      { repository: "org/a?b" },
      { repository: "fitchmultz/not-in-fleet" },
      { sourceRef: "a".repeat(39) },
      { releaseSource: "g".repeat(40) },
      { forkRef: "A".repeat(40) },
      { automationRef: `${plan.automationRef}\n` },
      { officialVersion: "1.2.3-beta.1" },
      { workflowPath: "ci.yml" },
      { workflowPath: ".github/workflows/sub/ci.yml" },
      { extraJson: "{" },
      { extraJson: "[]" },
      { receiptName: ".." },
      { receiptName: "-bad" },
      { receiptName: "one/two" },
      { requiredLanes: "[]" },
      { requiredLanes: '[{"os":"linux","host":"fork","node":26}]' },
    ]) {
      await check(
        { ...plan, ...patch },
        api,
        unused,
        uncovered(reasons.invalidInputs),
        JSON.stringify(patch),
      );
    }
    assert.equal(api.mock.callCount(), 0);
  });

  await t.test(
    "enforces parent count, version-only diff, bot signature, lock versions, source marker, and >1 MiB lockfile",
    async (sub) => {
      const noApi = sub.mock.fn(unused);
      for (const parents of [[], [base.parent, base.plan.releaseSource]]) {
        const sourceRef = commitTree(repo, base.bumpTree, parents, base.bump);
        await check({ ...base.plan, sourceRef }, noApi, unused, uncovered(reasons.singleParent));
      }
      for (const variant of [
        createBump(repo, { current: "1.0.0" }),
        createBump(repo, { lockVersion: "1.0.0", lockRootVersion: "1.0.1" }),
        createBump(repo, { lockVersion: "1.0.1", lockRootVersion: "1.0.0" }),
        createBump(repo, { previous: "1.1.0" }),
        createBump(repo, { current: "01.0.1" }),
      ]) {
        await check(variant.plan, noApi, unused, uncovered(reasons.notVersion));
      }
      assert.equal(noApi.mock.callCount(), 0);

      const nonVersionEdit = createBump(repo, { manifestPatch: { main: "other.js" } });
      await check(nonVersionEdit.plan, nonVersionEdit.api, unused, uncovered(reasons.notVersion));

      const unverified = createBump(repo);
      unverified.bot.commit.verification.verified = false;
      await check(unverified.plan, unverified.api, unused, uncovered(reasons.notVersion));

      const wrongMarker = sub.mock.fn(base.api);
      await check(
        { ...base.plan, releaseSource: base.parent },
        wrongMarker,
        unused,
        uncovered(reasons.notVersion),
      );
      assert.equal(wrongMarker.mock.callCount(), 1);

      for (const valid of [
        createBump(repo, { previous: "1.0.1-beta.2" }),
        createBump(repo, { largeLock: true }),
      ]) {
        await check(valid.plan, valid.api, () => valid.receipt, covered);
      }
    },
  );

  await t.test(
    "sanitizes ANSI, newlines, and GH_TOKEN without logging cause message",
    async (sub) => {
      const { plan, api, pullPath } = base;
      const token = "private-coverage-token";
      sub.mock.property(process, "env", { ...process.env, GH_TOKEN: token });
      const log = sub.mock.method(console, "error", () => {});
      const cause = Object.assign(new Error("private receipt contents"), {
        name: "\u001B[31mTransportError\u001B[0m",
        code: `EPIPE\r\n${token}`,
      });
      await check(
        plan,
        (path) => {
          if (path === pullPath) {
            throw new Error(`\u001B[31mFailed\u001B[0m\r\n::warning::${token}`, { cause });
          }
          return api(path);
        },
        unused,
        uncovered(reasons.inspectError),
      );
      assert.deepEqual(
        log.mock.calls.map(({ arguments: args }) => args),
        [
          [
            `${reasons.inspectError}: Failed ::warning::[redacted] (cause: TransportError, EPIPE [redacted])`,
          ],
        ],
      );
    },
  );
});
