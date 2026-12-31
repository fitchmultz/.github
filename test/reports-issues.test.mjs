import assert from "node:assert/strict";
import test from "node:test";
import { matchIssues, reportKey, retiredIssues } from "../scripts/report-canary.mjs";
import { issue, repo, runUrl } from "./fixtures/canary-report.mjs";

const key = reportKey(repo);

await test("marker ownership matches line 1 only and ignores quotes, fences, trailing text, and PRs", () => {
  const ownedLf = issue(10, repo, {
    updated_at: "2026-04-02T00:00:00Z",
    body: `${key}\nLatest qualification: ${runUrl}`,
  });
  const ownedCrlf = issue(11, repo, {
    updated_at: "2026-04-03T00:00:00Z",
    body: `${key}\r\nLatest qualification: ${runUrl}`,
  });
  const ownedOldest = issue(12, repo, {
    updated_at: "2026-04-01T00:00:00Z",
    body: `${key}\nOldest`,
  });
  const ownedClosed = issue(13, repo, {
    state: "closed",
    updated_at: "2026-04-05T00:00:00Z",
    body: `${key}\nClosed`,
  });
  const nonOwned = [
    issue(14, repo, { updated_at: "2026-04-06T00:00:00Z", body: `Discussion\n${key}` }),
    issue(15, repo, { updated_at: "2026-04-06T00:00:00Z", body: `> ${key}` }),
    issue(16, repo, { updated_at: "2026-04-06T00:00:00Z", body: `\`\`\`html\n${key}\n\`\`\`` }),
    issue(17, repo, { updated_at: "2026-04-06T00:00:00Z", body: `${key} trailing text` }),
    issue(18, repo, { updated_at: "2026-04-07T00:00:00Z", pull_request: {} }),
  ];

  const matched = matchIssues([ownedOldest, ownedClosed, ...nonOwned, ownedLf, ownedCrlf], { key });
  assert.equal(matched.canonical, ownedCrlf);
  assert.deepEqual(matched.duplicates, [ownedLf, ownedOldest]);
  assert.equal(matchIssues([ownedClosed], { key }).canonical, ownedClosed);
  assert.equal(matchIssues(nonOwned, { key }).canonical, undefined);
});

await test("recency prefers dated issues and breaks equal timestamps by issue number", () => {
  const issues = [
    issue(1),
    issue(2, repo, { updated_at: null }),
    issue(3, repo, { updated_at: "invalid" }),
    issue(5, repo, { updated_at: "1999-01-01T00:00:00Z" }),
    issue(4, repo, { updated_at: "1999-01-01T00:00:00Z" }),
  ];
  const matched = matchIssues(issues, { key });
  assert.equal(matched.canonical?.number, 4);
  assert.deepEqual(
    matched.duplicates.map(({ number }) => number),
    [5, 1, 2, 3],
  );
});

await test("retiredIssues selects only open marker-owned issues for removed repositories", () => {
  const inventory = [{ repo, kind: "extension", nodes: ["26"] }];
  const removedKey = reportKey("pi-local-agents-only");
  const retired = retiredIssues(
    [
      issue(96, "pi-local-agents-only", { body: `${removedKey}\r\nEvidence` }),
      issue(97, "pi-edit-session-in-place"),
      issue(10, "pi-fitch-kit-extra"),
      issue(1, repo),
      issue(2, "pi-local-agents-only", { state: "closed" }),
      issue(3, "infrastructure"),
      issue(4, "pi-local-agents-only", { pull_request: {} }),
      issue(5, "pi-local-agents-only", { body: `Quoted\n${removedKey}` }),
      issue(6, "pi-local-agents-only", { body: `\`\`\`\n${removedKey}\n\`\`\`` }),
      issue(7, "pi-local-agents-only", { body: `> ${removedKey}` }),
      issue(8, "pi-local-agents-only", { body: `${removedKey} extra` }),
      issue(9, "pi-local-agents-only", { body: "<!-- pi-compatibility:broken marker -->" }),
    ],
    inventory,
  );
  assert.deepEqual(
    retired.map(({ repo: retiredRepo, issue: item }) => [retiredRepo, item.number]),
    [
      ["pi-local-agents-only", 96],
      ["pi-edit-session-in-place", 97],
      ["pi-fitch-kit-extra", 10],
    ],
  );
  assert.equal(
    retiredIssues([issue(96, "pi-local-agents-only")], [{ repo: "pi-local-agents-only" }]).length,
    0,
    "a re-enrolled repository remains active",
  );
});
