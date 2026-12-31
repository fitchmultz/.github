import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { request } from "../scripts/npm-version.mjs";
import { serveHttp } from "./fixtures/http.mjs";
import { fixture } from "./fixtures/npm-version-harness.mjs";

const transport = fileURLToPath(new URL("./fixtures/npm-version-transport.mjs", import.meta.url));

await test("version CLI retains native transport cause and ref PATCH context without advancing main", (t) => {
  const f = fixture(t);
  const result = f.invoke(
    ["reconcile", "--source", f.source, "--app-slug", "pi-durable", "--package-qualified"],
    "push",
    {
      NODE_OPTIONS: `--import=${transport}`,
      FAKE_TRANSPORT_PATH: "/repos/fitchmultz/pi-oracle/git/refs/heads/main",
    },
  );
  assert.equal(f.ref("main"), f.first);
  assert.equal(f.state().botCommits.length, 1);
  assert.equal(result.status, 1, result.stderr);
  assert.match(
    result.stderr,
    /GitHub PATCH https:\/\/api\.github\.com\/repos\/fitchmultz\/pi-oracle\/git\/refs\/heads\/main/,
  );
  assert.match(result.stderr, /TypeError: fetch failed[\s\S]*\[cause\]:[\s\S]*UND_ERR_SOCKET/);
  assert.doesNotMatch(result.stderr, /read-fixture|app-fixture|sentinel-/);
});

await test("GitHub request keeps the original native cause without leaking headers, body, or query", async (t) => {
  const nativeFetch = globalThis.fetch;
  const base = await serveHttp(t, (incoming) => incoming.socket.destroy());
  t.after(() => {
    globalThis.fetch = nativeFetch;
  });
  /** @type {unknown} */
  let original;
  globalThis.fetch = async (_input, options) => {
    try {
      return await nativeFetch(`${base}/public?secret=sentinel-query`, options);
    } catch (error) {
      original = error;
      throw error;
    }
  };
  await assert.rejects(
    request("https://api.github.com/public?secret=sentinel-query#sentinel-fragment", {
      method: "POST",
      token: "sentinel-auth",
      body: { private: "sentinel-body" },
    }),
    (error) => {
      assert.ok(
        error instanceof Error &&
          error.cause instanceof Error &&
          error.cause.cause instanceof Error &&
          "code" in error.cause.cause,
      );
      assert.equal(error.cause, original);
      assert.equal(error.cause.cause.code, "UND_ERR_SOCKET");
      assert.match(
        error.message,
        /GitHub POST https:\/\/api\.github\.com\/public: transport failed/,
      );
      assert.doesNotMatch(inspect(error), /sentinel-/);
      return true;
    },
  );
});

await test("GitHub request rejects insecure, credentialed, and invalid URLs before fetching without leaking secrets", async (t) => {
  const fetchCall = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("fetch should not be called");
  });
  for (const [url, expected] of /** @type {const} */ ([
    ["http://example.invalid/path?token=sentinel-query", /GitHub requests require HTTPS/],
    [
      "https://sentinel-user:sentinel-password@example.invalid/public?token=sentinel-query#sentinel-fragment",
      /GitHub.*credentials/,
    ],
    ["https://sentinel-user:sentinel-password@[invalid?token=sentinel-query", /GitHub.*invalid/],
  ])) {
    await assert.rejects(
      request(url, {
        token: "sentinel-auth",
        body: { private: "sentinel-body" },
        method: "POST",
      }),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, expected);
        assert.doesNotMatch(inspect(error), /sentinel-/);
        return true;
      },
    );
  }
  assert.equal(fetchCall.mock.callCount(), 0);
});

await test("pagination parses Link parameters, stays on the initial origin, and rejects loops", async (t) => {
  /** @type {string[]} */
  const visited = [];
  const origin = await serveHttp(t, (incoming, outgoing) => {
    const path = incoming.url ?? "";
    visited.push(path);
    assert.equal(incoming.headers.authorization, "Bearer pagination-token");
    if (path === "/relative") {
      outgoing.setHeader(
        "Link",
        '</ignored>; title="example; rel=next, too"; rel=prev, </second>; title="x, y"; REL=NeXt',
      );
    } else if (path === "/cycle") {
      outgoing.setHeader("Link", '</cycle#different>; rel="next"');
    } else if (path === "/cross") {
      outgoing.setHeader("Link", '<https://example.invalid/secret-pagination-query>; rel="next"');
    } else if (path === "/credentials") {
      const host = incoming.headers.host ?? "";
      outgoing.setHeader(
        "Link",
        `<http://sentinel-user:sentinel-password@${host}/secret>; rel="next"`,
      );
    }
    outgoing.end(JSON.stringify([path]));
  });
  const options = { token: "pagination-token", paginate: true };
  assert.deepEqual(await request(`${origin}/relative`, options), ["/relative", "/second"]);
  await assert.rejects(request(`${origin}/cycle`, options), /repeats a visited URL/);
  for (const path of ["cross", "credentials"]) {
    await assert.rejects(request(`${origin}/${path}`, options), (error) => {
      assert.match(String(error), /expected the initial origin without credentials/);
      assert.doesNotMatch(String(error), /sentinel-user|sentinel-password|secret-pagination-query/);
      return true;
    });
  }
  assert.deepEqual(visited, ["/relative", "/second", "/cycle", "/cross", "/credentials"]);
});

await test("GitHub callers bound pagination and redact invalid JSON while preserving its cause", async (t) => {
  let requests = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (/** @type {string | URL} */ value, /** @type {RequestInit} */ options) => {
      const url = new URL(value);
      assert.ok(options.signal instanceof AbortSignal);
      requests++;
      if (url.pathname === "/pages") {
        return new Response("[]", {
          headers: { Link: `<?page=${requests}>; rel="alternate next"` },
        });
      }
      return new Response(url.pathname === "/empty" ? "" : "sentinel-body");
    },
  );
  const options = { token: "sentinel-token", paginate: true };
  await assert.rejects(request("https://api.github.com/pages", options), /exceeded 50 pages/);
  assert.equal(requests, 50);
  for (const path of ["empty", "broken"]) {
    await assert.rejects(
      request(`https://api.github.com/${path}?q=sentinel-query`, options),
      (error) => {
        assert.ok(error instanceof Error && error.cause instanceof SyntaxError);
        assert.equal(
          error.message,
          `GitHub GET https://api.github.com/${path}: invalid JSON (HTTP 200)`,
        );
        assert.doesNotMatch(inspect(error), /sentinel-/);
        return true;
      },
    );
  }
  assert.equal(
    await request("https://api.github.com/empty", { ...options, paginate: false }),
    undefined,
  );
});
