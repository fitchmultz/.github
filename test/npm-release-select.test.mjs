import assert from "node:assert/strict";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readObject, writeJson } from "../scripts/json-io.mjs";
import { githubRelease, releaseMarker } from "../scripts/npm-release-core.mjs";
import { releaseEvidence } from "../scripts/npm-release-evidence.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import {
  digestSha256,
  fileSha256Hex,
  fleetEntry,
  gnuTarPath,
  invoke,
  refused,
} from "./fixtures/npm-release-fixture.mjs";
import { publicationFixture, selectBoundary } from "./fixtures/npm-release-publication-fixture.mjs";

const receiptName = "verification-123-1.json";

await test("draft selection and recovery", async (suite) => {
  const f = publicationFixture(suite);
  const baseReceipt = join(f.directory, "release.json");
  const baseTarball = join(f.directory, f.candidate.filename);
  const baseReceiptDigest = digestSha256(baseReceipt);
  const baseTarballDigest = digestSha256(baseTarball);
  /** @param {Record<string, unknown>[]} assets */
  const draftRelease = (assets) =>
    githubRelease({
      tag_name: `v${f.version}`,
      draft: true,
      prerelease: false,
      body: releaseMarker(f.ref, f.candidate.integrity),
      assets,
    });

  await suite.test(
    "recoverDraft validates asset digests, receipt identity, tarball bytes, and fallback receipts",
    () => {
      const evidence = releaseEvidence(f.repository, fleetEntry, {
        "source-ref": f.ref,
        "release-source": f.ref,
      });
      const env = { ...process.env, PATH: gnuTarPath() };
      const prepared = { name: f.name, version: f.version, source: f.ref, releaseSource: f.ref };

      /** @param {Record<string, string>} files */
      const makeGh = (files) => {
        /** @type {string[]} */
        const downloads = [];
        /** @param {string[]} args */
        const gh = (args) => {
          const file = string(args[args.indexOf("--pattern") + 1]);
          const dest = string(args[args.indexOf("--dir") + 1]);
          downloads.push(file);
          copyFileSync(files[file] ?? join(f.directory, file), join(dest, file));
          return "";
        };
        return { gh, downloads };
      };
      /** @param {string} label */
      const recoveryRoot = (label) => {
        const dir = join(f.root, `rec-${label}`);
        mkdirSync(dir);
        return dir;
      };

      const corruptName = "verification-122-1.json";
      const corruptPath = join(f.root, corruptName);
      writeJson(corruptPath, { ...f.candidate, integrity: 42 });
      const fallbackGh = makeGh({ [corruptName]: corruptPath, [receiptName]: baseReceipt });
      const recovered = evidence.recoverDraft(
        draftRelease([
          { id: 3, name: corruptName, digest: digestSha256(corruptPath) },
          { id: 1, name: receiptName, digest: baseReceiptDigest },
          { id: 2, name: f.candidate.filename, digest: baseTarballDigest },
        ]),
        prepared,
        recoveryRoot("fallback"),
        fallbackGh.gh,
        env,
      );
      assert.ok(recovered);
      assert.equal(recovered.candidate.sha256, f.candidate.sha256);
      assert.deepEqual(fallbackGh.downloads, [corruptName, receiptName, f.candidate.filename]);

      const noReleaseSourcePath = join(f.root, "no-release-source.json");
      const noReleaseSource = readObject(baseReceipt);
      delete noReleaseSource["releaseSource"];
      writeJson(noReleaseSourcePath, noReleaseSource);
      assert.equal(
        evidence.recoverDraft(
          draftRelease([
            { id: 1, name: receiptName, digest: digestSha256(noReleaseSourcePath) },
            { id: 2, name: f.candidate.filename, digest: baseTarballDigest },
          ]),
          prepared,
          recoveryRoot("no-release-source"),
          makeGh({ [receiptName]: noReleaseSourcePath }).gh,
          env,
        ),
        null,
      );

      const tamperedTarball = join(f.root, "tampered.tgz");
      copyFileSync(baseTarball, tamperedTarball);
      appendFileSync(tamperedTarball, "changed after upload");
      const missingObsPath = join(f.root, "missing-obs.json");
      const missingObs = readObject(baseReceipt);
      for (const host of Object.values(readRecord(missingObs["hosts"]))) {
        delete readRecord(host)["observation"];
      }
      writeJson(missingObsPath, missingObs);

      /** @type {readonly [string, Record<string, unknown>[], Record<string, string>, RegExp][]} */
      const failures = [
        [
          "invalid-receipt-id",
          [{ id: 0, name: receiptName, digest: baseReceiptDigest }],
          {},
          /Invalid GitHub release receipt asset id/,
        ],
        [
          "changed-digest",
          [{ id: 1, name: receiptName, digest: "sha256:invalid" }],
          { [receiptName]: baseReceipt },
          /receipt checksum differs from GitHub/,
        ],
        [
          "missing-tarball",
          [{ id: 1, name: receiptName, digest: baseReceiptDigest }],
          { [receiptName]: baseReceipt },
          /candidate tarball is missing/,
        ],
        [
          "tampered-tarball",
          [
            { id: 1, name: receiptName, digest: baseReceiptDigest },
            { id: 2, name: f.candidate.filename, digest: baseTarballDigest },
          ],
          { [receiptName]: baseReceipt, [f.candidate.filename]: tamperedTarball },
          /tarball checksum differs from GitHub/,
        ],
        [
          "missing-observation",
          [
            { id: 1, name: receiptName, digest: digestSha256(missingObsPath) },
            { id: 2, name: f.candidate.filename, digest: baseTarballDigest },
          ],
          { [receiptName]: missingObsPath },
          /consumer used a different/,
        ],
      ];
      for (const [label, assets, files, pattern] of failures) {
        assert.throws(
          () =>
            evidence.recoverDraft(
              draftRelease(assets),
              prepared,
              recoveryRoot(label),
              makeGh(files).gh,
              env,
            ),
          pattern,
          label,
        );
      }
    },
  );

  await suite.test(
    "select CLI handles new candidates, valid draft recovery, and published/release guards",
    async (t) => {
      const baseAssets = [
        { id: 1, name: receiptName, digest: baseReceiptDigest },
        { id: 2, name: f.candidate.filename, digest: baseTarballDigest },
      ];
      const driftedReceipt = join(f.root, "notes-drift.json");
      writeJson(driftedReceipt, { ...readObject(baseReceipt), notes: "Different release notes." });

      /** @typedef {"new-candidate" | "matching" | "published-without-draft" | "unrelated-draft" | "prerelease-draft" | "duplicate-releases" | "notes-drift" | "integrity-mismatch"} CliMode */
      /** @type {readonly [CliMode, RegExp | null][]} */
      const cases = [
        ["new-candidate", null],
        ["matching", null],
        ["published-without-draft", /already published without a matching draft/],
        ["unrelated-draft", /not this exact automation candidate/],
        ["prerelease-draft", /not this exact automation candidate/],
        ["duplicate-releases", /Multiple GitHub releases found/],
        ["notes-drift", /notes differ from the exact source/],
        ["integrity-mismatch", /Published bytes differ from the saved draft/],
      ];

      for (const [mode, failure] of cases) {
        await t.test(mode, async (subtest) => {
          const receiptPath = mode === "notes-drift" ? driftedReceipt : baseReceipt;
          const assets =
            mode === "notes-drift"
              ? [{ id: 1, name: receiptName, digest: digestSha256(driftedReceipt) }, baseAssets[1]]
              : baseAssets;
          const release = {
            tag_name: `v${f.version}`,
            draft: true,
            prerelease: mode === "prerelease-draft",
            body:
              mode === "unrelated-draft"
                ? "Manual draft without automation marker"
                : releaseMarker(f.ref, f.candidate.integrity),
            assets,
          };
          let pages = [[release]];
          if (mode === "new-candidate" || mode === "published-without-draft") {
            pages = [[]];
          } else if (mode === "duplicate-releases") {
            pages = [[release, release]];
          }
          selectBoundary(subtest, f, pages, { [receiptName]: receiptPath });
          const data = mode === "new-candidate" ? f.metadata("4.0.0") : f.metadata(f.version);
          if (mode === "integrity-mismatch") {
            readRecord(data.versions[f.version])["dist"] = { integrity: "sha512-different" };
          }
          const selected = join(f.root, `selected-${mode}`);
          const result = await invoke(
            subtest,
            { ...f, output: join(f.root, `output-${mode}`) },
            "select",
            {
              args: ["--source-ref", f.ref, "--release-source", f.ref, "--output", selected],
              environment: f.environment,
              data,
            },
          );
          if (mode === "new-candidate") {
            assert.equal(result.failed, false, result.errors);
            assert.deepEqual(result.outputs, { recovered: "false" });
            assert.equal(existsSync(selected), false);
          } else if (mode === "matching") {
            assert.equal(result.failed, false, result.errors);
            assert.deepEqual(result.outputs, {
              recovered: "true",
              sha256: fileSha256Hex(baseTarball),
              "receipt-sha256": fileSha256Hex(baseReceipt),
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
            assert.ok(failure);
            refused(result, failure);
            assert.equal(existsSync(selected), false);
          }
        });
      }
    },
  );
});
