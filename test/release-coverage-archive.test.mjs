import assert from "node:assert/strict";
import test from "node:test";
import { createCliHarness, createReceiptZip } from "./fixtures/release-coverage-fixture.mjs";

const maxZipBytes = 8 * 1024 * 1024;
const zipLimit = "Qualification artifact zip exceeds the 8 MiB download limit";

await test("CLI rejects unsafe receipt archives and enforces the 8 MiB zip limit", async (t) => {
  const harness = await createCliHarness(t);
  const receiptJson = JSON.stringify(harness.receipt);

  await t.test(
    "malformed, symlinked, duplicate, missing, or oversized receipt entries fail safely",
    async () => {
      const cases = [
        {
          bytes: createReceiptZip(harness.root, receiptJson, { symlink: true }),
          diagnostic: "must be a single regular file",
        },
        {
          bytes: createReceiptZip(harness.root, receiptJson, { entries: "duplicate" }),
          diagnostic: "must be a single regular file",
        },
        {
          bytes: createReceiptZip(harness.root, receiptJson, { entries: "missing" }),
          diagnostic: "Could not read qualification receipt from the zip archive",
        },
        {
          bytes: createReceiptZip(harness.root, `\r\ncovered=true\r\n::warning::${harness.token}`),
          diagnostic: "is not valid JSON",
        },
        {
          bytes: createReceiptZip(harness.root, `${receiptJson}${" ".repeat(maxZipBytes)}`),
          diagnostic: "ENOBUFS",
        },
      ];
      for (const { bytes, diagnostic } of cases) {
        harness.state.sendZip = (response) => {
          response.end(bytes);
        };
        await harness.assertArtifactFailure(diagnostic);
      }
      harness.state.sendZip = harness.defaultZip;
    },
  );

  await t.test("oversized Content-Length is rejected even when the body is smaller", async () => {
    harness.state.sendZip = (response) => {
      response
        .writeHead(200, { "Content-Length": maxZipBytes + 1, Connection: "close" })
        .end(harness.validZip);
    };
    await harness.assertArtifactFailure(zipLimit);
    harness.state.sendZip = harness.defaultZip;
  });

  await t.test("a valid oversized zip streamed without Content-Length is rejected", async () => {
    const oversizedZip = createReceiptZip(harness.root, receiptJson, { storedBytes: maxZipBytes });
    assert.ok(oversizedZip.length > maxZipBytes);
    harness.state.sendZip = (response) => {
      response.write(oversizedZip.subarray(0, 1024));
      response.end(oversizedZip.subarray(1024));
    };
    await harness.assertArtifactFailure(zipLimit);
  });
});
