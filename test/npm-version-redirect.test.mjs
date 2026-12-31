import assert from "node:assert/strict";
import test from "node:test";
import timers from "node:timers/promises";
import { inspect } from "node:util";
import { releaseFetch } from "../scripts/release-fetch.mjs";
import { serveHttp } from "./fixtures/http.mjs";

/** @param {import("node:http").IncomingMessage} incoming @param {import("node:http").ServerResponse} outgoing */
function echoRequest(incoming, outgoing) {
  let body = "";
  incoming.setEncoding("utf8");
  incoming.on("data", (/** @type {string} */ chunk) => {
    body += chunk;
  });
  incoming.on("end", () => {
    outgoing.writeHead(200, {
      "Content-Type": "application/json",
      "X-Method": incoming.method ?? "",
    });
    outgoing.end(
      JSON.stringify({
        method: incoming.method,
        authorization: incoming.headers.authorization ?? null,
        cookie: incoming.headers.cookie ?? null,
        contentType: incoming.headers["content-type"] ?? null,
        body,
      }),
    );
  });
}

await test("releaseFetch follows redirect method rules and drops credentials when crossing origins", async (t) => {
  const other = await serveHttp(t, echoRequest);
  const base = await serveHttp(t, (incoming, outgoing) => {
    const path = incoming.url ?? "";
    if (path === "/echo") {
      echoRequest(incoming, outgoing);
    } else {
      const status = Number(path.slice(1));
      outgoing
        .writeHead(status, { Location: status === 308 ? `${other}/echo` : "./echo" })
        .end("redirected");
    }
  });
  const headers = {
    Authorization: "Bearer test-token",
    Cookie: "session=test",
    "Content-Type": "application/json",
  };
  for (const [status, method, nextMethod] of /** @type {const} */ ([
    [301, "POST", "GET"],
    [302, "POST", "GET"],
    [302, "PATCH", "PATCH"],
    [303, "PUT", "GET"],
    [307, "POST", "POST"],
    [308, "POST", "POST"],
  ])) {
    const response = await releaseFetch("GitHub", `${base}/${String(status)}`, {
      method,
      headers,
      body: "payload",
      redirect: "follow",
    });
    assert.deepEqual(await response.json(), {
      method: nextMethod,
      authorization: status === 308 ? null : headers.Authorization,
      cookie: status === 308 ? null : headers.Cookie,
      contentType: nextMethod === "GET" ? null : headers["Content-Type"],
      body: nextMethod === "GET" ? "" : "payload",
    });
  }
  assert.equal(
    (await releaseFetch("GitHub", `${base}/303`, { method: "HEAD" })).headers.get("x-method"),
    "HEAD",
  );
  const manual = await releaseFetch("GitHub", `${base}/302`, { redirect: "manual" });
  assert.equal(manual.status, 302);
  assert.equal(manual.headers.get("location"), "./echo");
});

await test("releaseFetch stops redirect loops and rejects invalid targets without leaking credentials", async (t) => {
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, {
        status: 301,
        headers: { Location: "/loop" },
      }),
  );
  const wait = t.mock.method(timers, "setTimeout", async () => undefined);
  await assert.rejects(releaseFetch("GitHub", "https://example.invalid/start"), /redirect limit/);
  assert.equal(fetch.mock.callCount(), 21);
  for (const [location, reason] of /** @type {const} */ ([
    ["http://example.invalid/insecure", /downgrade HTTPS/],
    [
      "https://sentinel-user:sentinel-password@example.invalid/private",
      /must not contain credentials/,
    ],
    ["ftp://example.invalid/unsupported", /must use HTTP or HTTPS/],
    ["https://[invalid?private=sentinel-query", /URL is invalid/],
  ])) {
    const before = fetch.mock.callCount();
    fetch.mock.mockImplementation(
      async () => new Response(null, { status: 302, headers: { Location: location } }),
    );
    await assert.rejects(releaseFetch("GitHub", "https://example.invalid/start"), (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, reason);
      assert.doesNotMatch(inspect(error), /sentinel-/);
      return true;
    });
    assert.equal(fetch.mock.callCount(), before + 1);
  }
  assert.equal(wait.mock.callCount(), 0);
});

await test("releaseFetch blocks public redirects to local hostnames and IPv4/IPv6 ranges", async (t) => {
  const start = "https://public.example.invalid/start";
  let location = "";
  const fetchCall = t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) =>
    url === start
      ? new Response(null, { status: 302, headers: { Location: location } })
      : new Response("target was fetched"),
  );
  for (const host of [
    "localhost",
    "demo.LOCALHOST.",
    "127.0.0.1",
    "0x7f000001",
    "169.254.169.254",
    "0.5.6.7",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[::ffff:127.0.0.1]",
    "[::ffff:a9fe:a9fe]",
  ]) {
    location = `https://${host}/target`;
    const before = fetchCall.mock.callCount();
    await assert.rejects(releaseFetch("npm", start), /redirect target.*local address/, host);
    assert.equal(fetchCall.mock.callCount(), before + 1, host);
  }
});

await test("releaseFetch rejects a public redirect if any resolved address is local or empty", async (t) => {
  const start = "https://public.example.invalid/start";
  const target = "https://cdn.example.invalid/archive";
  const fetchCall = t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) =>
    url === start ? Response.redirect(target) : new Response("downloaded"),
  );
  let addresses = [{ address: "8.8.8.8" }];
  const lookup = t.mock.fn(async (/** @type {string} */ hostname) => {
    assert.equal(hostname, "cdn.example.invalid");
    return addresses;
  });
  assert.equal(await (await releaseFetch("npm", start, { lookup })).text(), "downloaded");
  for (const address of [
    "127.0.0.1",
    "169.254.169.254",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "::",
    "::ffff:a9fe:a9fe",
  ]) {
    addresses = [{ address: "8.8.8.8" }, { address }];
    const before = fetchCall.mock.callCount();
    await assert.rejects(
      releaseFetch("npm", start, { lookup }),
      /redirect target.*local address/,
      address,
    );
    assert.equal(fetchCall.mock.callCount(), before + 1, address);
  }
  addresses = [];
  const beforeEmpty = fetchCall.mock.callCount();
  await assert.rejects(releaseFetch("npm", start, { lookup }), /did not resolve to an address/);
  assert.equal(fetchCall.mock.callCount(), beforeEmpty + 1);
  assert.equal(lookup.mock.callCount(), 9);
});

await test("releaseFetch can abort while checking a public redirect's DNS records", async (t) => {
  const fetchCall = t.mock.method(globalThis, "fetch", async () =>
    Response.redirect("https://cdn.example.invalid/archive"),
  );
  const controller = new AbortController();
  const reason = new Error("canceled during redirect lookup");
  /** @type {PromiseWithResolvers<{address: string}[]>} */
  const resolution = Promise.withResolvers();
  const response = releaseFetch("npm", "https://public.example.invalid/start", {
    signal: controller.signal,
    lookup: () => {
      controller.abort(reason);
      return resolution.promise;
    },
  });
  let observedRejection = false;
  const rejection = assert.rejects(response, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.cause, reason);
    observedRejection = true;
    return true;
  });
  await timers.setImmediate();
  const rejectedBeforeResolution = observedRejection;
  resolution.resolve([{ address: "8.8.8.8" }]);
  await rejection;
  assert.equal(rejectedBeforeResolution, true);
  assert.equal(fetchCall.mock.callCount(), 1);
});
