import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { releaseMarker } from "../scripts/npm-release-core.mjs";
import { readRecord } from "../scripts/validation.mjs";
import {
  cliPath,
  exec,
  fixture,
  forkRef,
  invoke,
  metadata,
  name,
  refused,
  repository,
  versionCommit,
} from "./fixtures/npm-release-fixture.mjs";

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

await test("a merged automatic version PR becomes a candidate with its original source and resolved hosts", async (t) => {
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
  assert.equal(existsSync(join(f.source, "published")), false);
});

await test("a later main commit cannot take over an unpublished version, but a superseding Bot version merge can replace it", async (t) => {
  const f = versionCommit(fixture(t));
  f.bumpRef = f.ref;
  writeFileSync(join(f.source, "later-change.txt"), "A later source change\n");
  exec("git", ["add", "later-change.txt"], f.source);
  exec("git", ["commit", "--quiet", "-m", "Later main change"], f.source);
  f.ref = exec("git", ["rev-parse", "HEAD"], f.source);

  const later = await invoke(t, { ...f, output: join(f.root, "out-later") }, "plan", {
    args: ["--source-ref", f.ref],
  });
  assert.equal(later.failed, false, later.errors);
  assert.deepEqual(later.outputs, { release: "false", source: f.ref, version: "4.0.1" });

  const draft = {
    tag_name: "v4.0.1",
    draft: true,
    body: releaseMarker(f.ref, "sha512-saved-candidate"),
  };
  const recovery = await invoke(t, { ...f, output: join(f.root, "out-recovery") }, "plan", {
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
  manifest["version"] = "4.0.2";
  writeJson(join(f.source, "package.json"), manifest);
  const changelog = join(f.source, "CHANGELOG.md");
  writeFileSync(
    changelog,
    `## 4.0.2\n\nSupersedes unpublished 4.0.1.\n\n${readFileSync(changelog, "utf8")}`,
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
  f.version = "4.0.2";

  const originalDraft = {
    tag_name: "v4.0.1",
    draft: true,
    body: releaseMarker(failed, "sha512-saved-candidate"),
    assets: [{ id: 27, name: "original.tgz", digest: "sha256:original" }],
  };
  const replacement = await invoke(t, { ...f, output: join(f.root, "out-replace") }, "plan", {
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
});

await test("plan resumes only this automation's exact-commit non-prerelease draft and guards GitHub release pagination", async (t) => {
  const f = versionCommit(fixture(t));
  const data = metadata("4.0.1");
  readRecord(data.versions["4.0.1"])["dist"] = { integrity: "sha512-published-candidate" };
  const validBody = releaseMarker(f.ref, "sha512-published-candidate");

  for (const kind of /** @type {const} */ ([
    "matching",
    "later-page",
    "other-source",
    "unrecognized",
    "finished",
    "prerelease",
    "forbidden",
    "duplicate",
    "too-many-pages",
  ])) {
    const draft = {
      tag_name: "v4.0.1",
      draft: kind !== "finished",
      prerelease: kind === "prerelease",
      body:
        kind === "unrecognized"
          ? "A maintainer's unrelated draft."
          : releaseMarker(
              kind === "other-source" ? "a".repeat(40) : f.ref,
              "sha512-published-candidate",
            ),
    };
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      tag_name: `v3.0.${index}`,
      draft: false,
    }));
    /** @type {object[][] | undefined} */
    let releasePages;
    if (kind === "later-page") {
      releasePages = [fullPage, [draft]];
    } else if (kind === "duplicate") {
      releasePages = [
        [
          { tag_name: "v4.0.1", draft: true, prerelease: false, body: validBody },
          { tag_name: "v4.0.1", draft: true, prerelease: false, body: validBody },
        ],
      ];
    } else if (kind === "too-many-pages") {
      releasePages = Array.from({ length: 55 }, () => fullPage);
    } else {
      releasePages = [[draft]];
    }

    const result = await invoke(t, { ...f, output: join(f.root, `out-${kind}`) }, "plan", {
      data,
      releasePages,
      releaseStatus: kind === "forbidden" ? 403 : 200,
      args: ["--source-ref", f.ref],
    });
    if (kind === "forbidden") {
      refused(result, /GitHub releases.*HTTP 403/);
    } else if (kind === "duplicate") {
      refused(result, /Multiple GitHub releases found for tag/);
    } else if (kind === "too-many-pages") {
      refused(result, /GitHub releases listing exceeded 50 pages/);
      assert.equal(
        result.requests.filter((url) => url.includes("/releases?per_page=100&page=")).length,
        50,
      );
    } else if (kind === "matching" || kind === "later-page") {
      assert.equal(result.failed, false, result.errors);
      assert.deepEqual(result.outputs, {
        release: "true",
        source: f.ref,
        version: "4.0.1",
        "release-source": f.trigger,
        "official-version": "9.8.7",
        "fork-ref": forkRef,
      });
      if (kind === "later-page") {
        assert.ok(
          result.requests.includes(
            `https://api.github.com/repos/${repository}/releases?per_page=100&page=2`,
          ),
        );
      }
    } else {
      assert.equal(result.failed, false, result.errors);
      assert.equal(result.outputs["release"], "false", kind);
    }
  }
});

await test("manual changes and unverified, non-Bot, or tampered version commits do not authorize release", async (t) => {
  const manual = fixture(t);
  const manualResult = await invoke(t, manual, "plan");
  assert.equal(manualResult.failed, false, manualResult.errors);
  assert.equal(manualResult.outputs["release"], "false");

  const f = versionCommit(fixture(t));
  for (const [label, commitRecord] of /** @type {const} */ ([
    [
      "user-author",
      { sha: f.ref, author: { type: "User" }, commit: { verification: { verified: true } } },
    ],
    [
      "unverified-bot",
      { sha: f.ref, author: { type: "Bot" }, commit: { verification: { verified: false } } },
    ],
    [
      "wrong-sha",
      {
        sha: "a".repeat(40),
        author: { type: "Bot" },
        commit: { verification: { verified: true } },
      },
    ],
  ])) {
    const result = await invoke(t, { ...f, output: join(f.root, `out-${label}`) }, "plan", {
      commitRecord,
    });
    assert.equal(result.failed, false, result.errors);
    assert.equal(result.outputs["release"], "false", label);
  }

  writeFileSync(join(f.source, "tampered.js"), "export const extra = 1;\n");
  exec("git", ["add", "tampered.js"], f.source);
  exec("git", ["commit", "--amend", "--no-edit", "--quiet"], f.source);
  f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
  const tamperedResult = await invoke(t, { ...f, output: join(f.root, "out-tampered") }, "plan");
  assert.equal(tamperedResult.failed, false, tamperedResult.errors);
  assert.equal(tamperedResult.outputs["release"], "false");
});

await test("plan refuses ownership violations, registry errors, downgrades, prereleases, and missing notes", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  const f = versionCommit(fixture(t));
  const foreignMaintainer = metadata();
  foreignMaintainer.maintainers = [{ name: "someone-else" }];
  const wrongRepo = metadata();
  readRecord(wrongRepo.versions["4.0.0"]?.["repository"])["url"] =
    "git+https://github.com/other/pi-oracle.git";

  for (const [label, options, pattern] of /** @type {const} */ ([
    ["maintainer", { data: foreignMaintainer }, /not maintained/],
    ["repository", { data: wrongRepo }, /repository identity/],
    ["registry-404", { status: 404, data: null }, /HTTP 404/],
    ["registry-503", { status: 503, data: null }, /HTTP 503/],
    ["downgrade", { data: metadata("4.0.2") }, /move latest backwards/],
  ])) {
    refused(
      await invoke(t, { ...f, output: join(f.root, `out-${label}`) }, "plan", options),
      pattern,
    );
  }

  const scoped = versionCommit(
    fixture(t, "4.1.1", undefined, "fitchmultz/pi-mcp-adapter", "@fitchmultz/pi-mcp-adapter"),
  );
  refused(
    await invoke(t, scoped, "plan", {
      status: 404,
      data: null,
      args: ["--source-ref", scoped.ref],
    }),
    /HTTP 404/,
  );

  const prerelease = versionCommit(fixture(t, "4.1.0-beta.1"));
  refused(await invoke(t, prerelease, "plan", { data: metadata("4.0.0") }), /stable x\.y\.z/);

  const unversionedNotes = versionCommit(
    fixture(t, "4.0.1", "## Unreleased\n\nPending changes.\n"),
  );
  refused(await invoke(t, unversionedNotes, "plan"), /versioned section/);
});

await test("CLI contract handles --help, invalid commands/options, and non-automatic channels", async (t) => {
  const help = spawnSync(process.execPath, [cliPath, "--help"], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "" },
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node scripts\/npm-release\.mjs/);

  const shortHelp = spawnSync(process.execPath, [cliPath, "-h"], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "malformed\ntoken" },
  });
  assert.equal(shortHelp.status, 0, shortHelp.stderr);
  assert.equal(shortHelp.stdout, help.stdout);

  for (const [args, repo, pattern] of /** @type {const} */ ([
    [[], repository, /Choose plan, select, prepare, verify, qualify, or publish/],
    [["plan", "extra"], repository, /Choose plan, select, prepare, verify, qualify, or publish/],
    [["bogus"], repository, /Unknown command/],
    [["plan"], "fitchmultz/pi-fitch-kit", /no enabled npm release channel/],
  ])) {
    const result = spawnSync(process.execPath, [cliPath, ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: repo },
    });
    assert.equal(result.status, 1, `expected failure for ${args.join(" ")}`);
    assert.match(result.stderr, pattern);
  }

  const unknownFlag = await invoke(t, fixture(t), "verify", { args: ["--bogus"] });
  refused(unknownFlag, /Unknown option '--bogus'/);
  assert.deepEqual(unknownFlag.requests, []);
});
