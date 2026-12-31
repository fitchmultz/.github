import assert from "node:assert/strict";
import test from "node:test";
import { identity as assertIdentity } from "../scripts/npm-release-core.mjs";
import { verifyPublication } from "../scripts/npm-registry-visibility.mjs";
import { readRecord, string } from "../scripts/validation.mjs";
import {
  fleetEntry,
  metadata,
  name,
  repository,
  repositoryUrl,
  virtualClock,
} from "./fixtures/npm-release-fixture.mjs";

const version = "4.0.1";
const integrity = "sha512-fixtureIntegrity==";
const candidate = { name, version, integrity };
/** @param {unknown} manifest */
const checkIdentity = (manifest) => assertIdentity(fleetEntry, repository, readRecord(manifest));
const publishedRecord = {
  name,
  version,
  repository: { url: repositoryUrl },
  dist: { integrity },
};
/** @param {string} [latest] @returns {import("./fixtures/npm-release-fixture.mjs").Metadata} */
const packument = (latest = version) => ({
  ...metadata(latest),
  versions: { [latest]: { ...publishedRecord, version: latest } },
});

/**
 * @param {import("node:test").TestContext} t
 * @param {{
 *   exact: () => Response | Promise<Response>,
 *   pack: () => Response | Promise<Response>,
 * }} handlers
 */
function mockRegistry(t, handlers) {
  /** @type {string[]} */
  const logs = [];
  t.mock.method(console, "log", (/** @type {unknown} */ value) => logs.push(String(value)));
  t.mock.method(globalThis, "fetch", async (/** @type {string | URL} */ url) => {
    const target = String(url);
    if (target === `https://registry.npmjs.org/${name}/${version}`) {
      return handlers.exact();
    }
    if (target === `https://registry.npmjs.org/${name}`) {
      return handlers.pack();
    }
    assert.fail(`Unexpected registry request: ${target}`);
  });
  return logs;
}

await test("verifyPublication waits across multi-minute propagation delays and transient 404s", async (t) => {
  for (const mode of /** @type {const} */ (["existing", "metadata-only", "metadata-404"])) {
    await t.test(mode, async (subtest) => {
      virtualClock(subtest);
      const logs = mockRegistry(subtest, {
        exact: () =>
          Response.json(publishedRecord, {
            status: mode !== "metadata-only" && Date.now() < 370_000 ? 404 : 200,
          }),
        pack: () => {
          const elapsed = Date.now();
          if (mode === "metadata-404" && elapsed < 380_000) {
            return Response.json(null, { status: 404 });
          }
          if (elapsed < 380_000) {
            return Response.json(packument("4.0.0"));
          }
          if (elapsed < 390_000) {
            return Response.json({ ...packument("4.0.0"), "dist-tags": {} });
          }
          if (elapsed < 400_000) {
            return Response.json({
              ...packument("4.0.0"),
              versions: { ...packument("4.0.0").versions, [version]: publishedRecord },
            });
          }
          return Response.json(packument());
        },
      });
      await verifyPublication(checkIdentity, candidate);
      const elapsed = Date.now();
      assert.ok(elapsed >= 400_000 && elapsed <= 420_000, `visible after ${elapsed}ms`);
      if (mode === "metadata-only") {
        assert.ok(logs.some((line) => line.includes("latest=4.0.0")));
      }
      if (mode === "metadata-404") {
        assert.ok(logs.some((line) => line.includes("package metadata HTTP 404")));
      }
    });
  }
});

await test("verifyPublication retries per-attempt TimeoutError while deadline has remaining budget", async (t) => {
  const advance = virtualClock(t);
  /** @type {AbortController | undefined} */
  let activeTimeout;
  t.mock.method(AbortSignal, "timeout", () => {
    activeTimeout = new AbortController();
    return activeTimeout.signal;
  });
  let exactAttempts = 0;
  const logs = mockRegistry(t, {
    exact: () => {
      exactAttempts++;
      if (exactAttempts === 1) {
        advance(30_000);
        const timeoutError = new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
        activeTimeout?.abort(timeoutError);
        throw timeoutError;
      }
      return Response.json(publishedRecord);
    },
    pack: () => Response.json(packument()),
  });
  await verifyPublication(checkIdentity, candidate);
  assert.equal(exactAttempts, 2);
  assert.ok(logs.some((line) => line.includes("registry request timed out")));
});

await test("verifyPublication fails closed on HTTP, transport, identity, integrity, staging tags, and shared expiry", async (t) => {
  const cases = /** @type {const} */ ([
    ["exact-403", /HTTP 403/, 0, 1, 0],
    ["metadata-503", /HTTP 503/, 7500, 1, 5],
    ["network", /transport failed: fixture network failure/, 7500, 5, 0],
    ["identity", /repository identity/, 0, 1, 0],
    ["maintainer", /not maintained/, 0, 1, 1],
    ["exact-integrity", /Published bytes differ/, 0, 1, 0],
    ["metadata-integrity", /Published bytes differ/, 0, 1, 1],
    ["staging-tag", /stable x\.y\.z/, 0, 1, 1],
    ["exact-expiry", /visibility timed out/, -1, -1, 0],
    ["exact-timeout-expiry", /visibility timed out/, 900_000, 1, 0],
    ["metadata-expiry", /visibility timed out/, -1, -1, -1],
  ]);

  for (const [kind, pattern, expectedElapsed, expectedExact, expectedPack] of cases) {
    await t.test(kind, async (subtest) => {
      const advance = virtualClock(subtest);
      const timeout = new AbortController();
      if (kind === "exact-timeout-expiry") {
        subtest.mock.method(AbortSignal, "timeout", () => timeout.signal);
      }
      let exactRequests = 0;
      let packRequests = 0;
      const logs = mockRegistry(subtest, {
        exact: () => {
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
          if (kind === "exact-403") {
            return Response.json(null, { status: 403 });
          }
          if (kind === "exact-expiry" || (kind === "metadata-expiry" && Date.now() < 850_000)) {
            return Response.json(null, { status: 404 });
          }
          if (kind === "identity") {
            return Response.json({
              ...publishedRecord,
              repository: { url: "https://github.com/other/package" },
            });
          }
          if (kind === "exact-integrity") {
            return Response.json({ ...publishedRecord, dist: { integrity: "sha512-other" } });
          }
          return Response.json(publishedRecord);
        },
        pack: () => {
          packRequests++;
          if (kind === "metadata-503") {
            return Response.json(null, { status: 503 });
          }
          if (kind === "metadata-expiry") {
            return Response.json(packument("4.0.0"));
          }
          const data = packument();
          if (kind === "maintainer") {
            data.maintainers = [{ name: "someone-else" }];
          } else if (kind === "metadata-integrity") {
            readRecord(data.versions[version])["dist"] = { integrity: "sha512-other" };
          } else if (kind === "staging-tag") {
            data["dist-tags"].latest = "0.0.0-stage";
            data.versions["0.0.0-stage"] = { name, version: "0.0.0-stage", stub: true };
          }
          return Response.json(data);
        },
      });

      await assert.rejects(() => verifyPublication(checkIdentity, candidate), pattern);
      const elapsed = Date.now();
      if (expectedElapsed >= 0) {
        assert.equal(elapsed, expectedElapsed);
      } else {
        assert.ok(elapsed >= 880_000 && elapsed <= 900_000, `expired at ${elapsed}ms`);
        assert.match(
          string(logs.at(-1)),
          kind === "exact-expiry" ? /exact version HTTP 404/ : /package version entry missing/,
        );
      }
      if (expectedExact >= 0) {
        assert.equal(exactRequests, expectedExact);
      }
      if (expectedPack >= 0) {
        assert.equal(packRequests, expectedPack);
      }
    });
  }
});
