import assert from "node:assert/strict";
import test from "node:test";
import { serveHttp } from "./fixtures/http.mjs";
import {
  covered,
  createCliHarness,
  fullPage,
  reasons,
  uncovered,
} from "./fixtures/release-coverage-fixture.mjs";

await test("CLI retries GitHub, selects the latest retained artifact, and isolates credentials from storage", async (t) => {
  const h = await createCliHarness(t);

  await t.test(
    "happy path retries 429/503, paginates artifacts, and strips storage headers",
    async () => {
      h.state.retries = [429, 503];
      await h.assertCli(covered);
      assert.equal(h.githubRequests.filter(({ path }) => path === h.commit).length, 3);
      assert.ok(h.githubRequests.some(({ path }) => path === `${h.listing}&page=2`));
      assert.ok(h.githubRequests.some(({ path }) => path === h.download));
      for (const { auth, version } of h.githubRequests) {
        assert.equal(auth, `Bearer ${h.token}`);
        assert.equal(version, "2022-11-28");
      }
      assert.deepEqual(h.blobRequests, [{ auth: undefined, version: undefined, url: h.blobPath }]);
    },
  );

  await t.test(
    "artifact listing distinguishes exact 1000-entry boundary from truncation",
    async () => {
      for (const total_count of [undefined, 1001, 1000]) {
        h.state.fullListingPage = { total_count, artifacts: [h.latest, ...fullPage.slice(1)] };
        const blobBefore = h.blobRequests.length;
        const complete = total_count === 1000;
        if (complete) {
          await h.assertCli(covered);
        } else {
          await h.assertArtifactFailure("Qualification artifact listing exceeded pagination limit");
        }
        assert.equal(h.blobRequests.length, blobBefore + Number(complete));
      }
      h.state.fullListingPage = undefined;
    },
  );

  await t.test(
    "incomplete listings, unavailable artifacts, and malformed metadata never reach storage",
    async () => {
      const second = `${h.listing}&page=2`;
      const firstPage = h.state.routes[h.listing];
      const secondPage = h.state.routes[second];
      const blobBefore = h.blobRequests.length;

      h.state.routes[second] = { artifacts: [h.wrongName, h.expired, h.tied, h.latest] };
      await h.assertArtifactFailure("Qualification artifact listing is incomplete");

      for (const { artifacts, diagnostic } of [
        { artifacts: [h.expired, h.wrongName], diagnostic: "No retained qualification artifact" },
        {
          artifacts: [{ ...h.latest, id: 0 }],
          diagnostic: "Invalid qualification artifact metadata",
        },
        {
          artifacts: [{ ...h.latest, created_at: "not-a-date" }],
          diagnostic: "Invalid qualification artifact metadata",
        },
      ]) {
        h.state.routes[h.listing] = { total_count: artifacts.length, artifacts };
        await h.assertArtifactFailure(diagnostic);
      }
      assert.equal(h.blobRequests.length, blobBefore);
      h.state.routes[h.listing] = firstPage;
      h.state.routes[second] = secondPage;
    },
  );

  await t.test("unexpected download responses never disclose the signed storage URL", async () => {
    const blobBefore = h.blobRequests.length;
    /** @type {Array<[string, (response: import("node:http").ServerResponse) => void]>} */
    const redirectCases = [
      [
        "Expected an artifact download redirect; GitHub returned HTTP 200",
        (response) => {
          response.writeHead(200, { Location: `${h.blob}${h.blobPath}` });
          response.flushHeaders();
        },
      ],
      [
        "Expected an artifact download redirect; GitHub returned HTTP 302",
        (response) => {
          response.writeHead(302).end();
        },
      ],
      [
        "Could not reach qualification artifact storage",
        (response) => {
          response.writeHead(302, { Location: `file:///archive${h.blobPath}` }).end();
        },
      ],
    ];
    for (const [diagnostic, handler] of redirectCases) {
      h.state.sendRedirect = handler;
      await h.assertArtifactFailure(diagnostic);
    }
    assert.equal(h.blobRequests.length, blobBefore);

    h.state.sendRedirect = h.defaultRedirect;
    h.state.sendZip = (response) => {
      response.writeHead(500).end("private-redirect-token");
    };
    await h.assertArtifactFailure("Artifact storage returned HTTP 500");
    assert.equal(h.blobRequests.length, blobBefore + 1);
    h.state.sendZip = h.defaultZip;
  });

  await t.test("GitHub 404 reports relative GET path and writes uncovered output", async () => {
    const route = h.runPath();
    const saved = h.state.routes[route];
    delete h.state.routes[route];
    await h.assertCli(uncovered(reasons.inspectError), `GitHub GET ${route}: HTTP 404`);
    h.state.routes[route] = saved;
  });

  await t.test(
    "non-HTTPS and credentialed GITHUB_API_URL exit 1 before sending credentials",
    async () => {
      let leaked = false;
      const insecure = await serveHttp(t, (_request, response) => {
        leaked = true;
        response.writeHead(200).end("{}");
      });
      for (const badApiUrl of [insecure, "https://user:pass@api.github.com"]) {
        await assert.rejects(h.runCli({ GITHUB_API_URL: badApiUrl }), (error) => {
          assert.ok(error instanceof Error && "code" in error && error.code === 1);
          assert.ok(
            "stderr" in error &&
              typeof error.stderr === "string" &&
              error.stderr.includes("GITHUB_API_URL must be an HTTPS URL without credentials"),
          );
          assert.ok(!error.stderr.includes(h.token));
          return true;
        });
      }
      assert.equal(leaked, false);
    },
  );
});
