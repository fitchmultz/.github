import assert from "node:assert/strict";
import test from "node:test";
import { evidence, failureReports } from "../scripts/report-canary.mjs";
import { failure, fork, official, repo, runUrl, staticPass } from "./fixtures/canary-report.mjs";

/** @typedef {import("../scripts/report-canary.mjs").Evidence} Evidence */
/** @typedef {import("../scripts/report-canary.mjs").HostEvidence} HostEvidence */
/** @typedef {import("../scripts/fleet.mjs").FleetEntry} FleetEntry */

/**
 * @param {Evidence[]} results
 * @param {FleetEntry} [entry]
 */
function report(results, entry = { repo }) {
  const reports = failureReports(results, runUrl, [entry]);
  assert.equal(reports.length, 1);
  const [only] = reports;
  assert.ok(only);
  return only;
}

await test("a report needs every configured host, platform, Node major, and matching source", () => {
  const node24 = (/** @type {Evidence} */ lane) => ({ ...lane, node: "v24.24.0" });
  const darwin = (/** @type {Evidence} */ lane) => ({ ...lane, platform: "darwin" });
  const inventory = { repo, nodes: ["24", "26"], extraPlatforms: ["macos-latest"] };
  const lanes = [official, fork, node24(official), node24(fork), darwin(official), darwin(fork)];
  assert.equal(report(lanes, inventory).complete, true);

  const partial = report([official]);
  assert.equal(partial.failed, false);
  assert.equal(partial.complete, false);

  const required = lanes.slice(0, -1);
  /** @type {[string, Evidence][]} */
  const missingSubstitutes = [
    ["host", darwin(official)],
    ["platform", fork],
    ["Node major", node24(darwin(fork))],
  ];
  for (const [missing, substitute] of missingSubstitutes) {
    assert.equal(report([...required, substitute], inventory).complete, false, missing);
  }

  /** @type {[string, Evidence[], FleetEntry][]} */
  const incompleteCases = [
    ["macOS-primary rejects linux", [official, fork], { repo, os: "macos-latest" }],
    ["mismatched runtime source", [official, { ...fork, source: "c".repeat(40) }], { repo }],
    [
      "empty source",
      [
        { ...official, source: "" },
        { ...fork, source: "" },
      ],
      { repo },
    ],
    ["unlisted repo", [{ ...official, repo: "retired" }], { repo }],
  ];
  for (const [reason, results, entry] of incompleteCases) {
    assert.equal(report(results, entry).complete, false, reason);
  }
  assert.equal(
    report([darwin(official), darwin(fork)], { repo, os: "macos-latest" }).complete,
    true,
  );
});

await test("split qualification needs clean static and runtime evidence from one source", () => {
  const runtime = [
    { ...official, runtimeOnly: true },
    { ...fork, runtimeOnly: true },
  ];
  assert.equal(report([...runtime, staticPass]).complete, true);
  assert.equal(report(runtime).complete, false, "missing static evidence");

  /** @type {[string, Evidence][]} */
  const badStatic = [
    ["different source", { ...staticPass, source: "c".repeat(40) }],
    ["dirty source", { ...staticPass, sourceDirty: true }],
  ];
  for (const [reason, staticLane] of badStatic) {
    assert.equal(report([...runtime, staticLane]).complete, false, reason);
  }
  assert.equal(
    report([{ ...staticPass, flavor: "official", platform: "linux", node: "v26.15.1" }, fork])
      .complete,
    false,
    "static lane must never satisfy a runtime lane",
  );
  assert.equal(report([{ ...official, sourceDirty: true }, fork]).complete, false);
  assert.equal(report([{ ...official, host: undefined, target: undefined }, fork]).complete, false);
  assert.equal(
    report([{ ...official, host: undefined, target: "unresolved" }, fork]).complete,
    false,
  );
});

await test("different builds of the same host cannot combine into complete evidence", () => {
  const inventory = { repo, extraPlatforms: ["macos-latest"] };
  const macOfficial = { ...official, platform: "darwin" };
  const macFork = { ...fork, platform: "darwin" };
  assert.equal(report([official, fork, macOfficial, macFork], inventory).complete, true);

  /** @type {[Evidence, Evidence][]} */
  const mixedPairs = [
    [{ ...macOfficial, host: { version: "0.87.0" } }, macFork],
    [macOfficial, { ...macFork, host: { ...fork.host, provenance: { ref: "c".repeat(40) } } }],
  ];
  for (const [candidate, changed] of mixedPairs) {
    assert.equal(report([official, fork, candidate, changed], inventory).complete, false);
  }
});

await test("evidence() normalizes valid lanes and rejects invalid fields at the boundary", () => {
  const parsedRuntime = evidence({
    ...official,
    error: "line 1\nline 2",
    runtimeOnly: true,
    sourceDirty: false,
    secondaryErrors: [{ phase: "cleanup", error: "rm failed\nstack" }],
  });
  assert.equal(parsedRuntime.target, "0.86.1");
  assert.equal(parsedRuntime.runtimeOnly, true);
  assert.equal(parsedRuntime.sourceDirty, false);
  assert.deepEqual(parsedRuntime.secondaryErrors, [
    { phase: "cleanup", error: "rm failed\nstack" },
  ]);

  const parsedStatic = evidence(staticPass);
  assert.equal(parsedStatic.lane, "static");
  assert.equal(parsedStatic.target, "unresolved");
  assert.equal(parsedStatic.runtimeOnly, false);
  assert.equal(parsedStatic.sourceDirty, false);

  /** @type {[unknown, RegExp][]} */
  const invalid = [
    [null, /artifact must be a JSON object/],
    [[], /artifact must be a JSON object/],
    [{ ...official, repo: "../escape" }, /Invalid qualification repository/],
    [{ ...official, repo: "infrastructure" }, /cannot be infrastructure/],
    [{ ...official, result: "skipped" }, /Invalid qualification result/],
    [{ ...official, source: "abc123" }, /Invalid qualification source commit/],
    [{ ...official, source: "A".repeat(40) }, /Invalid qualification source commit/],
    [{ ...official, lane: "" }, /lane must be a non-empty single-line string/],
    [{ ...official, lane: "official\ninjected" }, /lane must be a non-empty single-line string/],
    [{ ...official, flavor: undefined }, /Runtime qualification artifact must specify flavor/],
    [{ ...official, flavor: "unrecognized" }, /Invalid qualification flavor/],
    [{ ...official, platform: undefined }, /platform must be a string/],
    [{ ...official, node: "v26.15.1\ninjected" }, /node must be a non-empty single-line string/],
    [{ ...official, phase: "install\nbad" }, /phase must not contain CR or LF/],
    [{ ...official, target: "0.86.1\nbad" }, /target must not contain CR or LF/],
    [{ ...official, runtimeOnly: "false" }, /runtimeOnly must be a boolean/],
    [{ ...official, sourceDirty: 1 }, /sourceDirty must be a boolean/],
    [{ ...official, host: null }, /host must be a JSON object/],
    [{ ...official, host: { provenance: [] } }, /host.provenance must be a JSON object/],
    [
      { ...official, host: { provenance: { ref: "fork\ninjected" } } },
      /host.provenance.ref must not contain CR or LF/,
    ],
    [{ ...official, error: 123 }, /error must be a string/],
    [{ ...official, secondaryErrors: "not-array" }, /secondaryErrors must be an array/],
    [
      { ...official, secondaryErrors: [{ phase: "clean\nup", error: "x" }] },
      /secondaryErrors\[\]\.phase must be a non-empty single-line string/,
    ],
    [
      { ...official, secondaryErrors: [{ phase: "cleanup", error: 123 }] },
      /secondaryErrors\[\]\.error must be a string/,
    ],
  ];
  for (const [artifact, diagnostic] of invalid) {
    assert.throws(() => evidence(artifact), diagnostic);
  }

  /** @type {[string, string][]} */
  const forbiddenStaticFields = [
    ["flavor", official.flavor],
    ["platform", official.platform],
    ["node", official.node],
  ];
  for (const [field, value] of forbiddenStaticFields) {
    assert.throws(() => evidence({ ...staticPass, [field]: value }), {
      message: `Static qualification artifact must not specify ${field}`,
    });
  }
});

await test("provenance pins the tested host and early failures fall back to their requested target", () => {
  const provenance = { ref: "d".repeat(40), version: "0.86.2" };
  /** @type {[HostEvidence | undefined, string, string][]} */
  const cases = [
    [{ version: "0.86.1", provenance }, "0.87.0", provenance.ref],
    [{ version: "0.86.1", provenance: { version: provenance.version } }, "0.87.0", "0.86.1"],
    [{ provenance: { version: provenance.version } }, "0.87.0", provenance.version],
    [undefined, "0.87.0", "0.87.0"],
    [{ version: "", provenance: { ref: "", version: "" } }, "", "unresolved"],
  ];
  for (const [host, target, expected] of cases) {
    assert.equal(evidence({ ...official, host, target }).target, expected);
  }
});

await test("one repository tracker carries both hosts deterministically across upgrades", () => {
  const macFork = { ...fork, platform: "darwin" };
  const first = report([failure, macFork]);
  assert.equal(first.title, `Pi compatibility: ${repo}`);
  assert.equal(first.key, `<!-- pi-compatibility:${repo} -->`);
  assert.equal(first.failed, true);
  assert.match(first.body, /official 0\.86\.1 \/ linux \/ v26/);
  assert.ok(first.body.includes(`fork ${fork.host.provenance.ref} / darwin / v26`));
  assert.match(first.body, /SDK probe failed/);

  const [updated] = failureReports(
    [{ ...failure, host: { version: "0.87.0" } }, macFork],
    runUrl.replace("123", "124"),
  );
  assert.equal(updated?.key, first.key);

  const customInventory = [
    { repo: "a-repo", kind: "extension" },
    { repo: "Z-repo", kind: "extension" },
  ];
  const aOfficial = { ...official, repo: "a-repo" };
  const aFork = { ...fork, repo: "a-repo" };
  const zOfficial = { ...official, repo: "Z-repo" };
  const zFork = { ...fork, repo: "Z-repo" };
  const forward = failureReports([aOfficial, zOfficial, aFork, zFork], runUrl, customInventory);
  const reversed = failureReports([zFork, aFork, zOfficial, aOfficial], runUrl, customInventory);
  assert.deepEqual(forward, reversed);
});

await test("reproduction commands rerun the failed check and quote untrusted targets", () => {
  const target = "0.86.1; printf 'literal' $HOME";
  const full = report([{ ...failure, phase: "published-npm", host: undefined, target }]).body;
  assert.match(full, /^- official .*: \*\*failed\*\* \(published-npm\); source /m);
  assert.match(
    full,
    /^node scripts\/qualify\.mjs .* --target '0\.86\.1; printf '\\''literal'\\'' \$HOME' .* --published$/m,
  );
  assert.doesNotMatch(full, /--runtime-only/);

  const runtime = report([{ ...failure, runtimeOnly: true }]).body;
  assert.match(
    runtime,
    /^node scripts\/qualify\.mjs .* --target 0\.86\.1 .* --published --runtime-only$/m,
  );

  const staticFailure = report([{ ...staticPass, result: "failed" }]);
  assert.equal(staticFailure.failed, true);
  assert.match(staticFailure.body, /^npm ci --ignore-scripts && npm run check:static$/m);
  assert.doesNotMatch(staticFailure.body, /undefined/);
});

await test("failure logs cannot break out of their Markdown block or crowd out cleanup errors", () => {
  const fenced = report([
    {
      ...failure,
      error: "Before\n````\nafter",
      secondaryErrors: [{ phase: "cleanup", error: "nested ```backticks```" }],
    },
  ]).body;
  assert.match(
    fenced,
    /^`````text\nBefore\n````\nafter\n\nSecondary error \(cleanup\):\nnested ```backticks```\n`````$/m,
  );

  const crowded = report([
    {
      ...failure,
      error: `Primary failure ${"p".repeat(6000)}`,
      secondaryErrors: [{ phase: "cleanup", error: "Could not clean up" }],
    },
  ]).body;
  const log = /^```text\n([\s\S]*?)\n```$/m.exec(crowded)?.[1];
  assert.ok(log !== undefined && log.length <= 5000);
  assert.match(log, /^Primary failure/);
  assert.match(log, /Could not clean up/);

  const noSecondary = report([failure]).body;
  const emptySecondary = report([{ ...failure, secondaryErrors: [] }]).body;
  assert.equal(emptySecondary, noSecondary);

  const emptyBoth = report([
    { ...failure, error: "", secondaryErrors: [{ phase: "cleanup", error: "" }] },
  ]).body;
  assert.match(
    emptyBoth,
    /^```text\nSee the failing job log\n\nSecondary error \(cleanup\):\nSee the failing job log\n```$/m,
  );
});
