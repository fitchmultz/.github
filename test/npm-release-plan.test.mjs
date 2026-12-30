import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { readRecord } from "../scripts/validation.mjs";
import { releaseMarker } from "../scripts/npm-release-core.mjs";
import {
  cliPath,
  digestSha256,
  exec,
  fileSha256Hex,
  fixture,
  forkRef,
  invoke,
  metadata,
  name,
  refused,
  repository,
  versionCommit,
} from "./fixtures/npm-release-fixture.mjs";
import { publicationFixture, selectBoundary } from "./fixtures/npm-release-publication-fixture.mjs";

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

await test("a merged automatic version PR becomes a candidate with its original source", async (t) => {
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
  assert.equal(result.requests.filter((url) => url.endsWith("/latest")).length, 1);
  assert.equal(
    result.requests.filter(
      (url) => url === "https://api.github.com/repos/fitchmultz/pi/commits/main",
    ).length,
    1,
  );
  assert.equal(existsSync(join(f.source, "published")), false);
});

await test("a later main commit cannot take over an unpublished automatic version, but a new Bot version merge can replace it", async (t) => {
  const f = versionCommit(fixture(t));
  f.bumpRef = f.ref;
  writeFileSync(join(f.source, "later-change.txt"), "A later source change\n");
  exec("git", ["add", "later-change.txt"], f.source);
  exec("git", ["commit", "--quiet", "-m", "Later main change"], f.source);
  f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
  const result = await invoke(t, f, "plan", { args: ["--source-ref", f.ref] });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, { release: "false", source: f.ref, version: "4.0.1" });
  writeFileSync(f.output, "");
  const draft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${f.ref} sha512-saved-candidate -->`,
  };
  const recovery = await invoke(t, f, "plan", {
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
    `## 4.0.2\n\nSupersedes unpublished 4.0.1 and includes the corrective source.\n\n${readFileSync(changelog, "utf8")}`,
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
  f.trigger = fixed;
  f.version = "4.0.2";
  writeFileSync(f.output, "");
  const originalDraft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${failed} sha512-saved-candidate -->`,
    assets: [{ id: 27, name: "original.tgz", digest: "sha256:original" }],
  };
  const replacement = await invoke(t, f, "plan", {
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
  assert.equal(exec("git", ["merge-base", failed, f.ref], f.source), failed);
});

await test("an automatic version's exact reviewed commit can resume its saved draft", async (t) => {
  const f = versionCommit(fixture(t));
  const data = metadata("4.0.1");
  readRecord(data.versions["4.0.1"])["dist"] = { integrity: "sha512-saved-candidate" };
  const draft = {
    tag_name: "v4.0.1",
    draft: true,
    body: `<!-- pi-npm-release: ${f.ref} sha512-saved-candidate -->`,
  };
  const result = await invoke(t, f, "plan", {
    data,
    releasePages: [[draft]],
    args: ["--source-ref", f.ref],
  });
  assert.equal(result.failed, false, result.errors);
  assert.deepEqual(result.outputs, {
    release: "true",
    source: f.ref,
    version: "4.0.1",
    "release-source": f.trigger,
    "official-version": "9.8.7",
    "fork-ref": forkRef,
  });
});

await test("manual changes do not authorize release and verification requires the planned release source", async (t) => {
  const f = fixture(t);
  const result = await invoke(t, f, "plan");
  assert.equal(result.failed, false, result.errors);
  assert.equal(result.outputs["release"], "false");
  rmSync(f.output);
  refused(
    await invoke(t, f, "verify", { args: ["--artifact", f.root, "--source-ref", f.ref] }),
    /requires exact --release-source/,
  );
});

await test("only this automation's exact-commit draft is resumed after npm publication succeeds", async (t) => {
  for (const kind of /** @type {const} */ ([
    "matching",
    "later-page",
    "other-source",
    "unrecognized",
    "finished",
    "forbidden",
  ])) {
    const f = versionCommit(fixture(t));
    const data = metadata("4.0.1");
    readRecord(data.versions["4.0.1"])["dist"] = { integrity: "sha512-published-candidate" };
    const draft = {
      draft: kind !== "finished",
      body:
        kind === "unrecognized"
          ? "A maintainer's unrelated draft."
          : `<!-- pi-npm-release: ${kind === "other-source" ? "a".repeat(40) : f.ref} sha512-published-candidate -->`,
    };
    const releasePages =
      kind === "later-page"
        ? [
            Array.from({ length: 100 }, (_, index) => ({
              tag_name: `v3.0.${index}`,
              draft: false,
            })),
            [{ ...draft, tag_name: "v4.0.1" }],
          ]
        : undefined;
    const result = await invoke(t, f, "plan", {
      data,
      draft,
      releasePages,
      releaseStatus: kind === "forbidden" ? 403 : 200,
    });
    if (kind === "forbidden") {
      refused(result, /GitHub releases.*HTTP 403/);
    } else {
      assert.equal(result.failed, false, result.errors);
      assert.equal(result.outputs["release"], String(kind === "matching" || kind === "later-page"));
      if (kind === "later-page") {
        assert.ok(
          result.requests.includes(
            `https://api.github.com/repos/${repository}/releases?per_page=100&page=2`,
          ),
        );
      }
    }
  }
});

await test("foreign npm ownership, source identity changes and registry failures never become release candidates", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const kind of /** @type {const} */ (["maintainer", "repository", "unavailable"])) {
    const f = fixture(t);
    const data = metadata();
    if (kind === "maintainer") {
      data.maintainers = [{ name: "someone-else" }];
    }
    if (kind === "repository") {
      readRecord(data.versions["4.0.0"]?.["repository"])["url"] =
        "git+https://github.com/other/pi-oracle.git";
    }
    const result = await invoke(t, f, "plan", { data, status: kind === "unavailable" ? 503 : 200 });
    refused(
      result,
      { maintainer: /not maintained/, repository: /repository identity/, unavailable: /HTTP 503/ }[
        kind
      ],
    );
  }
});

await test("a marker without a GitHub-verified Bot version-only commit cannot authorize publication", async (t) => {
  for (const makeRecord of [
    (/** @type {string} */ sha) => ({
      sha,
      author: { type: "User" },
      commit: { verification: { verified: true } },
    }),
    (/** @type {string} */ sha) => ({
      sha,
      author: { type: "Bot" },
      commit: { verification: { verified: false } },
    }),
    () => ({
      sha: "a".repeat(40),
      author: { type: "Bot" },
      commit: { verification: { verified: true } },
    }),
  ]) {
    const f = versionCommit(fixture(t));
    const result = await invoke(t, f, "plan", { commitRecord: makeRecord(f.ref) });
    assert.equal(result.failed, false, result.errors);
    assert.equal(result.outputs["release"], "false");
  }
  const tampered = versionCommit(fixture(t));
  writeFileSync(join(tampered.source, "tampered.js"), "export const extra = 1;\n");
  exec("git", ["add", "tampered.js"], tampered.source);
  exec("git", ["commit", "--amend", "--no-edit", "--quiet"], tampered.source);
  tampered.ref = exec("git", ["rev-parse", "HEAD"], tampered.source);
  const tamperedResult = await invoke(t, tampered, "plan");
  assert.equal(tamperedResult.failed, false, tamperedResult.errors);
  assert.equal(tamperedResult.outputs["release"], "false");
});

await test("downgrades and prereleases cannot move the automated latest channel", async (t) => {
  for (const [version, latest, reason] of /** @type {const} */ ([
    ["4.0.0", "4.0.1", /move latest backwards/],
    ["4.1.0-beta.1", "4.0.0", /stable x.y.z/],
  ])) {
    const f = versionCommit(fixture(t, version));
    refused(await invoke(t, f, "plan", { data: metadata(latest) }), reason);
  }
});

await test("missing, empty or duplicate versioned release notes block a new release", async (t) => {
  for (const changelog of [
    "## Unreleased\n\nPending changes.\n",
    "## 4.0.1\n\n## 4.0.0\n\nOlder.\n",
    "## 4.0.1\n\nOne.\n\n## [4.0.1]\n\nTwo.\n",
  ]) {
    const f = versionCommit(fixture(t, "4.0.1", changelog));
    refused(await invoke(t, f, "plan"), /versioned section|notes are empty/);
  }
});

await test("published scoped channels reject a missing registry release", async (t) => {
  for (const [repo, version] of /** @type {const} */ ([
    ["pi-subagents", "0.44.4"],
    ["pi-mcp-adapter", "4.1.1"],
    ["pi-apply-edits", "1.1.35"],
  ])) {
    const f = versionCommit(
      fixture(t, version, undefined, `fitchmultz/${repo}`, `@fitchmultz/${repo}`),
    );
    const result = await invoke(t, f, "plan", {
      status: 404,
      data: null,
      args: ["--source-ref", f.ref],
    });
    refused(result, /HTTP 404/);
    assert.equal(existsSync(join(f.source, "published")), false);
    assert.equal(exec("git", ["status", "--porcelain"], f.source), "");
  }
});

await test("registry 404 and identity, notes, or HTTP error guards are strictly enforced on every channel", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const kind of /** @type {const} */ ([
    "unscoped",
    "scoped",
    "namespace",
    "repository",
    "private",
    "prerelease",
    "direct",
    "notes",
    401,
    403,
    429,
    503,
  ])) {
    const scopedRepo = "fitchmultz/pi-mcp-adapter";
    const repo = kind === "unscoped" ? repository : scopedRepo;
    const scopedName =
      kind === "namespace" ? "@someone-else/pi-mcp-adapter" : "@fitchmultz/pi-mcp-adapter";
    const packageName = kind === "unscoped" ? name : scopedName;
    let f = fixture(
      t,
      kind === "prerelease" ? "4.1.1-beta.1" : "4.1.1",
      kind === "notes" ? "## Unreleased\n\nPending.\n" : undefined,
      repo,
      packageName,
    );
    if (kind === "repository" || kind === "private") {
      const manifest = readObject(join(f.source, "package.json"));
      if (kind === "private") {
        manifest["private"] = true;
      } else {
        readRecord(manifest["repository"])["url"] =
          "git+https://github.com/other/pi-mcp-adapter.git";
      }
      writeJson(join(f.source, "package.json"), manifest);
      exec("git", ["add", "."], f.source);
      exec("git", ["commit", "--quiet", "-m", "Invalid identity"], f.source);
      f.ref = exec("git", ["rev-parse", "HEAD"], f.source);
    }
    f = versionCommit(f);
    const existingData = {
      name: packageName,
      maintainers: [{ name: "fitchmultz" }],
      "dist-tags": { latest: "4.0.0" },
      versions: {
        "4.0.0": {
          name: packageName,
          version: "4.0.0",
          repository: { type: "git", url: `git+https://github.com/${repo}.git` },
        },
      },
    };
    const isRegistryError = kind === "unscoped" || kind === "scoped" || typeof kind === "number";
    let status = 200;
    if (typeof kind === "number") {
      status = kind;
    } else if (kind === "unscoped" || kind === "scoped") {
      status = 404;
    }
    const result = await invoke(t, f, "plan", {
      status,
      data: isRegistryError ? null : existingData,
      commitRecord:
        kind === "direct"
          ? { sha: f.ref, author: { type: "User" }, commit: { verification: { verified: false } } }
          : undefined,
    });
    const reasons = {
      unscoped: /HTTP 404/,
      scoped: /HTTP 404/,
      namespace: /Package name differs/,
      repository: /repository identity/,
      private: /Private packages/,
      prerelease: /stable x.y.z/,
      notes: /versioned section/,
    };
    if (kind === "direct") {
      assert.equal(result.failed, false, result.errors);
      assert.equal(result.outputs["release"], "false");
    } else {
      refused(result, typeof kind === "number" ? new RegExp(`HTTP ${kind}`) : reasons[kind]);
    }
  }
});

await test("an unfinished published draft recovers only its original release bytes and rejects incomplete receipts", async (t) => {
  for (const mode of /** @type {const} */ ([
    "matching",
    "changed-digest",
    "corrupt-integrity",
    "missing-tarball",
    "tampered-tarball",
    "missing-release-source",
    "missing-observation",
    "missing-official-provenance",
  ])) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest);
      const receiptName = "verification-123-1.json";
      const receiptPath = join(f.directory, "release.json");
      const tarball = join(f.directory, f.candidate.filename);
      if (mode === "missing-release-source") {
        const saved = readObject(receiptPath);
        delete saved["releaseSource"];
        writeJson(receiptPath, saved);
      } else if (mode === "missing-observation") {
        const saved = readObject(receiptPath);
        for (const host of Object.values(readRecord(saved["hosts"]))) {
          delete readRecord(host)["observation"];
        }
        writeJson(receiptPath, saved);
      } else if (mode === "missing-official-provenance") {
        const saved = readObject(receiptPath);
        delete readRecord(readRecord(saved["hosts"])["official"])["provenance"];
        writeJson(receiptPath, saved);
      }
      const release = {
        tag_name: `v${f.version}`,
        draft: true,
        body: `<!-- pi-npm-release: ${f.ref} ${f.candidate.integrity} -->`,
        assets: [
          {
            id: 1,
            name: receiptName,
            digest: mode === "changed-digest" ? "sha256:invalid" : digestSha256(receiptPath),
          },
        ],
      };
      if (mode !== "missing-tarball") {
        release.assets.push({ id: 2, name: f.candidate.filename, digest: digestSha256(tarball) });
      }
      if (mode === "tampered-tarball") {
        appendFileSync(tarball, "changed after upload");
      }
      /** @type {Record<string, string>} */
      const receipts = { [receiptName]: receiptPath };
      const downloadOrder = [receiptName, f.candidate.filename];
      if (mode === "corrupt-integrity") {
        const asset = "verification-122-1.json";
        const path = join(f.directory, asset);
        writeJson(path, { ...f.candidate, integrity: 42 });
        release.assets.unshift({ id: 3, name: asset, digest: digestSha256(path) });
        receipts[asset] = path;
        downloadOrder.unshift(asset);
      }
      const downloads = selectBoundary(subtest, f, [[release]], receipts);
      const selected = join(f.root, "selected");
      const result = await invoke(subtest, f, "select", {
        args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
        environment: f.environment,
        data: f.metadata(),
      });
      if (mode === "matching" || mode === "corrupt-integrity") {
        assert.equal(result.failed, false, result.errors);
        assert.deepEqual(downloads, downloadOrder);
        assert.deepEqual(result.outputs, {
          recovered: "true",
          sha256: fileSha256Hex(tarball),
          "receipt-sha256": fileSha256Hex(receiptPath),
        });
        const files = [f.candidate.filename, "release-notes.md", "release.json"];
        assert.deepEqual(readdirSync(selected).sort(), files.toSorted());
        for (const file of files) {
          assert.deepEqual(
            readFileSync(join(selected, file)),
            readFileSync(join(f.directory, file)),
          );
        }
      } else {
        const patterns = {
          "changed-digest": /receipt checksum differs from GitHub/,
          "missing-tarball": /candidate tarball is missing/,
          "tampered-tarball": /tarball checksum differs from GitHub/,
          "missing-release-source": /not this exact automation candidate/,
          "missing-observation": /consumer used a different/,
          "missing-official-provenance": /Missing official host identity/,
        };
        refused(result, patterns[mode]);
        assert.equal(existsSync(selected), false);
        assert.deepEqual(
          downloads,
          ["tampered-tarball", "missing-observation", "missing-official-provenance"].includes(mode)
            ? downloadOrder
            : [receiptName],
        );
      }
    });
  }
});

await test("plan fails explicitly if GitHub release pagination exceeds 50 pages", async (t) => {
  const f = versionCommit(fixture(t));
  const fullPage = Array.from({ length: 100 }, (_, index) => ({
    tag_name: `v0.0.${index}`,
    draft: false,
  }));
  const releasePages = Array.from({ length: 55 }, () => fullPage);
  const result = await invoke(t, f, "plan", { releasePages, args: ["--source-ref", f.ref] });
  refused(result, /GitHub releases listing exceeded 50 pages/);
  assert.equal(
    result.requests.filter((url) => url.includes("/releases?per_page=100&page=")).length,
    50,
  );
});

await test("CLI contract handles --help, missing/extra/unknown commands, and non-automatic channels", () => {
  const help = spawnSync(process.execPath, [cliPath, "--help"], {
    encoding: "utf8",
    env: { ...process.env, GH_TOKEN: "" },
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /select inspects GitHub draft releases without mutating remote state/);
  assert.match(help.stdout, /writes any recovered candidate to --output/);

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
});

await test("unknown CLI flags fail without an unhandled import rejection", async (t) => {
  const result = await invoke(t, fixture(t), "verify", { args: ["--bogus"] });
  refused(result, /Unknown option '--bogus'/);
  assert.deepEqual(result.requests, []);
});

await test("plan refuses duplicate releases for the same tag and ignores prerelease drafts", async (t) => {
  const f = versionCommit(fixture(t));
  const duplicate = await invoke(t, f, "plan", {
    releasePages: [
      [
        { tag_name: `v${f.version}`, draft: true, prerelease: false, body: "" },
        { tag_name: `v${f.version}`, draft: true, prerelease: false, body: "" },
      ],
    ],
    args: ["--source-ref", f.ref],
  });
  refused(duplicate, /Multiple GitHub releases found for tag/);

  const data = metadata(f.version);
  readRecord(data.versions[f.version])["dist"] = { integrity: "sha512-saved-candidate" };
  const prereleaseDraft = await invoke(t, f, "plan", {
    data,
    releasePages: [
      [
        {
          tag_name: `v${f.version}`,
          draft: true,
          prerelease: true,
          body: releaseMarker(f.ref, "sha512-saved-candidate"),
        },
      ],
    ],
    args: ["--source-ref", f.ref],
  });
  assert.equal(prereleaseDraft.failed, false, prereleaseDraft.errors);
  assert.equal(prereleaseDraft.outputs["release"], "false");
});

await test("select covers new candidates, published-without-draft, unrelated drafts, drift, duplicates, prereleases, and invalid receipt ids", async (t) => {
  const cases = /** @type {const} */ ([
    "new-candidate",
    "published-without-draft",
    "unrelated-draft",
    "notes-drift",
    "integrity-mismatch",
    "duplicate-releases",
    "prerelease-draft",
    "invalid-receipt-id",
  ]);
  for (const mode of cases) {
    await t.test(mode, async (subtest) => {
      const f = publicationFixture(subtest);
      const receiptName = "verification-123-1.json";
      const receiptPath = join(f.directory, "release.json");
      const baseRelease = {
        tag_name: `v${f.version}`,
        draft: true,
        prerelease: mode === "prerelease-draft",
        body:
          mode === "unrelated-draft"
            ? "Manual draft without automation marker"
            : releaseMarker(f.ref, f.candidate.integrity),
        assets: [
          {
            id: mode === "invalid-receipt-id" ? 0 : 1,
            name: receiptName,
            digest: digestSha256(receiptPath),
          },
          {
            id: 2,
            name: f.candidate.filename,
            digest: digestSha256(join(f.directory, f.candidate.filename)),
          },
        ],
      };
      let releasePages = [[baseRelease]];
      if (mode === "new-candidate" || mode === "published-without-draft") {
        releasePages = [[]];
      } else if (mode === "duplicate-releases") {
        releasePages = [[baseRelease, baseRelease]];
      }
      if (mode === "notes-drift") {
        const saved = readObject(receiptPath);
        saved["notes"] = "Different release notes.";
        writeJson(receiptPath, saved);
        baseRelease.assets[0] = {
          id: 1,
          name: receiptName,
          digest: digestSha256(receiptPath),
        };
      }
      selectBoundary(subtest, f, releasePages, { [receiptName]: receiptPath });
      const data = mode === "new-candidate" ? f.metadata("4.0.0") : f.metadata(f.version);
      if (mode === "integrity-mismatch") {
        readRecord(data.versions[f.version])["dist"] = { integrity: "sha512-different" };
      }
      const selected = join(f.root, "selected");
      const result = await invoke(subtest, f, "select", {
        args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
        environment: f.environment,
        data,
      });
      if (mode === "new-candidate") {
        assert.equal(result.failed, false, result.errors);
        assert.deepEqual(result.outputs, { recovered: "false" });
        assert.equal(existsSync(selected), false);
      } else {
        const patterns = {
          "published-without-draft": /already published without a matching draft/,
          "unrelated-draft": /not this exact automation candidate/,
          "notes-drift": /notes differ from the exact source/,
          "integrity-mismatch": /Published bytes differ from the saved draft/,
          "duplicate-releases": /Multiple GitHub releases found/,
          "prerelease-draft": /not this exact automation candidate/,
          "invalid-receipt-id": /Invalid GitHub release receipt asset id/,
        };
        refused(result, patterns[mode]);
        assert.equal(existsSync(selected), false);
      }
    });
  }
});
