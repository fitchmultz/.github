import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import timers from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { fixture } from "./fixtures/npm-version-harness.mjs";
import { request } from "../scripts/npm-version.mjs";
import { releaseFetch } from "../scripts/release-fetch.mjs";

const transport = fileURLToPath(new URL("./fixtures/npm-version-transport.mjs", import.meta.url));

/** @param {import("node:child_process").SpawnSyncReturns<string>} result @param {string} context */
function rejected(result, context) {
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes(context), result.stderr);
  assert.match(result.stderr, /TypeError: fetch failed/);
  assert.match(result.stderr, /\[cause\]:/);
  assert.match(result.stderr, /UND_ERR_SOCKET/);
  for (const secret of [
    "read-fixture",
    "app-fixture",
    "cursor-fixture",
    "durable-fixture",
    "sentinel-query",
    "sentinel-fragment",
    "sentinel-body",
    "sentinel-user",
    "sentinel-password",
  ]) {
    assert.ok(!result.stderr.includes(secret), `Diagnostic leaked ${secret}`);
  }
}

await test("version CLI retains native transport cause and the final ref PATCH context without advancing main", (t) => {
  const f = fixture(t);
  const result = f.invoke(
    ["reconcile", "--source", f.source, "--app-slug", "pi-durable", "--package-qualified"],
    "push",
    {
      NODE_OPTIONS: `--import=${transport}`,
      FAKE_TRANSPORT_PATH: "/repos/fitchmultz/pi-oracle/git/refs/heads/main",
    },
  );
  assert.equal(f.ref("main"), f.first, "Rejected ref update must leave remote main unchanged");
  assert.equal(
    f.state().botCommits.length,
    1,
    "Signed commit creation must precede the ref PATCH rejection",
  );
  rejected(
    result,
    "GitHub PATCH https://api.github.com/repos/fitchmultz/pi-oracle/git/refs/heads/main",
  );
});

await test("GitHub request keeps the original native cause without logging headers, bodies or endpoint query data", async (t) => {
  const nativeFetch = globalThis.fetch;
  const server = createServer((incoming) => incoming.socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => {
    globalThis.fetch = nativeFetch;
    server.close();
  });
  /** @type {unknown} */
  let original;
  globalThis.fetch = async (_input, options) => {
    try {
      return await nativeFetch(
        `http://127.0.0.1:${address.port}/public?secret=sentinel-query`,
        options,
      );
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

await test("releaseFetch retries transient GET socket drops and 5xx gateway errors, but never retries POST", async (t) => {
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  let getSocketCalls = 0;
  let getStatusCalls = 0;
  let postSocketCalls = 0;
  let postStatusCalls = 0;
  const server = createServer((incoming, outgoing) => {
    if (incoming.url === "/socket-get") {
      getSocketCalls++;
      if (getSocketCalls <= 2) {
        incoming.socket.destroy();
        return;
      }
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ ok: true, attempts: getSocketCalls }));
      return;
    }
    if (incoming.url === "/gateway-get") {
      getStatusCalls++;
      const status = [502, 503][getStatusCalls - 1] ?? 200;
      outgoing.writeHead(status, { "Content-Type": "application/json" });
      outgoing.end(JSON.stringify({ status, attempts: getStatusCalls }));
      return;
    }
    if (incoming.url === "/permanent-503") {
      outgoing.writeHead(503, { "Content-Type": "text/plain" });
      outgoing.end("unavailable");
      return;
    }
    if (incoming.url === "/socket-post") {
      postSocketCalls++;
      incoming.socket.destroy();
      return;
    }
    if (incoming.url === "/gateway-post") {
      postStatusCalls++;
      outgoing.writeHead(502, { "Content-Type": "text/plain" });
      outgoing.end("bad gateway");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;

  const recoveredSocket = await releaseFetch("GitHub", `${base}/socket-get`);
  assert.equal(recoveredSocket.status, 200);
  assert.deepEqual(await recoveredSocket.json(), { ok: true, attempts: 3 });
  assert.equal(getSocketCalls, 3);

  const recoveredGateway = await releaseFetch("Cursor", `${base}/gateway-get`);
  assert.equal(recoveredGateway.status, 200);
  assert.deepEqual(await recoveredGateway.json(), { status: 200, attempts: 3 });
  assert.equal(getStatusCalls, 3);

  const exhaustedGateway = await releaseFetch("npm", `${base}/permanent-503`);
  assert.equal(exhaustedGateway.status, 503);
  assert.equal(exhaustedGateway.bodyUsed, true);

  await assert.rejects(
    releaseFetch("Pi Durable", `${base}/socket-post`, { method: "POST", body: "{}" }),
    /Pi Durable POST http:\/\/127\.0\.0\.1:\d+\/socket-post: transport failed/,
  );
  assert.equal(postSocketCalls, 1);

  const postGateway = await releaseFetch("GitHub", `${base}/gateway-post`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(postGateway.status, 502);
  assert.equal(postGateway.bodyUsed, true);
  assert.equal(postStatusCalls, 1);
  assert.deepEqual(delays, [500, 1000, 500, 1000, 500, 1000, 2000, 4000]);
});

await test("releaseFetch honors numeric and HTTP-date Retry-After on 429 and 503 responses", async (t) => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  /** @type {Map<string, { status: number, header?: string }>} */
  const retryFailures = new Map([
    ["/429-seconds", { status: 429, header: "2" }],
    ["/503-date", { status: 503, header: new Date(now + 3_000).toUTCString() }],
    ["/503-past", { status: 503, header: new Date(now - 3_000).toUTCString() }],
    ["/429-date", { status: 429, header: new Date(now + 4_000).toUTCString() }],
    ["/429-rfc850", { status: 429, header: "Thursday, 01-Jan-26 00:00:02 GMT" }],
    ["/503-asctime", { status: 503, header: "Thu Jan  1 00:00:02 2026" }],
    ["/503-asctime-padded", { status: 503, header: "Thu Jan 01 00:00:02 2026" }],
    ["/503-feb-29", { status: 503, header: "Sat, 29 Feb 2025 00:00:02 GMT" }],
    ["/503-feb-31", { status: 503, header: "Sat, 31 Feb 2026 00:00:00 GMT" }],
    ["/503-rfc850-feb-31", { status: 503, header: "Saturday, 31-Feb-26 00:00:00 GMT" }],
    ["/503-hour-24", { status: 503, header: "Thu, 01 Jan 2026 24:00:00 GMT" }],
    ["/503-second-60", { status: 503, header: "Thu, 01 Jan 2026 00:00:60 GMT" }],
    ["/503-wrong-weekday", { status: 503, header: "Fri, 01 Jan 2026 00:00:02 GMT" }],
    ["/503-five-digit-year", { status: 503, header: "Sat, 01 Jan 10000 00:00:00 GMT" }],
    ["/503-iso", { status: 503, header: "2026-01-01T00:00:02Z" }],
    ["/503-seconds", { status: 503, header: "1.5" }],
    ["/503-exact-budget", { status: 503, header: "8" }],
    ["/503-retry-after-10", { status: 503, header: "10" }],
    ["/429-retry-after-15", { status: 429, header: "15" }],
    ["/503-retry-after-30", { status: 503, header: "30" }],
    ["/503-date-exact-budget", { status: 503, header: new Date(now + 30_000).toUTCString() }],
    ["/503-missing", { status: 503 }],
    ["/429-missing", { status: 429 }],
    ["/503-invalid", { status: 503, header: "not-a-date" }],
    ["/503-negative", { status: 503, header: "-5" }],
    ["/503-negative-one", { status: 503, header: "-1" }],
    ["/503-list", { status: 503, header: "2, 5" }],
    ["/503-plus", { status: 503, header: "+5" }],
    ["/503-dotted", { status: 503, header: "1.2.3" }],
  ]);
  /** @type {Map<string, { status: number, header: string }>} */
  const stopFailures = new Map([
    ["/503-huge", { status: 503, header: "999" }],
    ["/429-retry-after-60", { status: 429, header: "60" }],
    ["/503-retry-after-60", { status: 503, header: "60" }],
    ["/429-huge-date", { status: 429, header: new Date(now + 60_000).toUTCString() }],
    ["/503-huge-date", { status: 503, header: new Date(now + 999_000).toUTCString() }],
  ]);
  /** @type {Map<string, number>} */
  const calls = new Map();
  const server = createServer((incoming, outgoing) => {
    const path = incoming.url ?? "";
    const count = (calls.get(path) ?? 0) + 1;
    calls.set(path, count);
    const stopFailure = stopFailures.get(path);
    if (stopFailure !== undefined) {
      outgoing.writeHead(stopFailure.status, {
        "Content-Type": "text/plain",
        "Retry-After": stopFailure.header,
      });
      outgoing.end("retry");
      return;
    }
    const failure = retryFailures.get(path);
    if (failure !== undefined && count === 1) {
      /** @type {Record<string, string>} */
      const headers = { "Content-Type": "text/plain" };
      if (failure.header !== undefined) {
        headers["Retry-After"] = failure.header;
      }
      outgoing.writeHead(failure.status, headers);
      outgoing.end("retry");
      return;
    }
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end(JSON.stringify({ ok: true, attempts: count }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;

  for (const [path, expectedDelay] of /** @type {const} */ ([
    ["/429-seconds", 2000],
    ["/503-date", 3000],
    ["/503-past", 0],
    ["/429-date", 4000],
    ["/429-rfc850", 2000],
    ["/503-asctime", 2000],
    ["/503-asctime-padded", 2000],
    ["/503-feb-29", 500],
    ["/503-feb-31", 500],
    ["/503-rfc850-feb-31", 500],
    ["/503-hour-24", 500],
    ["/503-second-60", 500],
    ["/503-wrong-weekday", 500],
    ["/503-five-digit-year", 500],
    ["/503-iso", 500],
    ["/503-seconds", 1500],
    ["/503-exact-budget", 8000],
    ["/503-retry-after-10", 10_000],
    ["/429-retry-after-15", 15_000],
    ["/503-retry-after-30", 30_000],
    ["/503-date-exact-budget", 30_000],
    ["/503-missing", 500],
    ["/429-missing", 500],
    ["/503-invalid", 500],
    ["/503-negative", 500],
    ["/503-negative-one", 500],
    ["/503-list", 500],
    ["/503-plus", 500],
    ["/503-dotted", 500],
  ])) {
    delays.length = 0;
    const response = await releaseFetch("GitHub", `${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.equal(calls.get(path), 2, path);
    assert.deepEqual(delays, [expectedDelay], path);
  }

  for (const [path, expectedStatus] of /** @type {const} */ ([
    ["/503-huge", 503],
    ["/429-retry-after-60", 429],
    ["/503-retry-after-60", 503],
    ["/429-huge-date", 429],
    ["/503-huge-date", 503],
  ])) {
    delays.length = 0;
    const response = await releaseFetch("GitHub", `${base}${path}`);
    assert.equal(response.status, expectedStatus, path);
    assert.equal(calls.get(path), 1, path);
    assert.deepEqual(delays, [], path);
  }
});

await test("releaseFetch enforces a cumulative 30s retry wait budget across repeated Retry-After 503 responses", async (t) => {
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  let attempts = 0;
  const server = createServer((_incoming, outgoing) => {
    attempts++;
    outgoing.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "10" });
    outgoing.end("unavailable");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => server.close());
  const response = await releaseFetch("GitHub", `http://127.0.0.1:${address.port}/persistent-10`);
  assert.equal(response.status, 503);
  assert.equal(attempts, 4);
  assert.deepEqual(delays, [10_000, 10_000, 10_000]);
});

await test("releaseFetch retries per-attempt TimeoutError when attemptTimeoutMs is set, while respecting caller abort", async (t) => {
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  let attempts = 0;
  const fetchMock = t.mock.method(
    globalThis,
    "fetch",
    async (/** @type {unknown} */ _input, /** @type {RequestInit | undefined} */ init) => {
      attempts++;
      assert.ok(init?.signal !== undefined && init.signal !== null);
      assert.equal(init.signal.aborted, false);
      if (attempts <= 2) {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      }
      return Response.json({ ok: true, attempts });
    },
  );
  const response = await releaseFetch("GitHub", "https://example.invalid/slow", {
    attemptTimeoutMs: 5_000,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, attempts: 3 });
  assert.deepEqual(delays, [500, 1000]);

  const callerError = new DOMException("caller cancelled", "AbortError");
  const controller = new AbortController();
  controller.abort(callerError);
  let abortedAttempts = 0;
  fetchMock.mock.mockImplementation(async () => {
    abortedAttempts++;
    throw new DOMException("aborted", "AbortError");
  });
  await assert.rejects(
    releaseFetch("GitHub", "https://example.invalid/aborted", {
      signal: controller.signal,
      attemptTimeoutMs: 5_000,
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, callerError);
      return true;
    },
  );
  assert.equal(abortedAttempts, 1);
});

await test("releaseFetch retries when a 200 response stalls after flushing headers", async (t) => {
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  let attempts = 0;
  /** @type {Set<import("node:net").Socket>} */
  const sockets = new Set();
  const server = createServer((incoming, outgoing) => {
    sockets.add(incoming.socket);
    incoming.socket.once("close", () => sockets.delete(incoming.socket));
    attempts++;
    if (attempts === 1) {
      outgoing.writeHead(200, { "Content-Type": "application/json" });
      outgoing.flushHeaders();
      outgoing.write('{"ok":');
      return;
    }
    outgoing.writeHead(200, { "Content-Type": "application/json" });
    outgoing.end(JSON.stringify({ ok: true, attempts }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
    server.close();
  });

  const response = await releaseFetch("GitHub", `http://127.0.0.1:${address.port}/stalled-body`, {
    attemptTimeoutMs: 300,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, attempts: 2 });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [500]);
});

await test("releaseFetch rejects with the caller timeout reason when aborted during backoff", async (t) => {
  let requests = 0;
  const server = createServer((_incoming, outgoing) => {
    requests++;
    outgoing.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
    outgoing.end("unavailable");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => server.close());
  const timeoutError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const controller = new AbortController();
  t.mock.method(timers, "setTimeout", async () => {
    controller.abort(timeoutError);
    throw new DOMException("The operation was aborted", "AbortError");
  });
  await assert.rejects(
    releaseFetch("npm", `http://127.0.0.1:${address.port}/backoff`, {
      signal: controller.signal,
    }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, timeoutError);
      return true;
    },
  );
  assert.equal(requests, 1);
});

/** @param {import("node:test").TestContext} t @param {import("node:http").RequestListener} handler */
async function localServer(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${address.port}`;
}

await test("releaseFetch validates protocols and timer limits, and snapshots caller URL objects", async (t) => {
  const input = new URL("https://example.invalid/original");
  /** @type {string[]} */
  const calls = [];
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    calls.push(url);
    return new Response(null, { status: calls.length === 1 ? 503 : 200 });
  });
  t.mock.method(timers, "setTimeout", async () => {
    input.pathname = "/mutated";
  });
  for (const url of ["file:///tmp/input", "ftp://example.invalid", "data:text/plain,secret"]) {
    await assert.rejects(releaseFetch("npm", url), /must use HTTP or HTTPS/);
  }
  for (const attemptTimeoutMs of [
    0,
    -1,
    Infinity,
    Number.NaN,
    0.5,
    2_147_483_648,
    Number.MAX_SAFE_INTEGER,
  ]) {
    await assert.rejects(
      releaseFetch("npm", input, { attemptTimeoutMs }),
      /attemptTimeoutMs.*positive integer/,
    );
  }
  assert.deepEqual(calls, []);
  assert.equal((await releaseFetch("npm", input, { attemptTimeoutMs: 2_147_483_647 })).status, 200);
  assert.deepEqual(calls, ["https://example.invalid/original", "https://example.invalid/original"]);
});

await test("releaseFetch redacts native invalid-header and request-construction errors without retry", async (t) => {
  const delay = t.mock.method(timers, "setTimeout", async () => undefined);
  const base = "https://example.invalid/resource?private=sentinel-query";
  for (const init of [
    { headers: { Authorization: "Bearer sentinel-token\r\nX-Test: value" } },
    { headers: { Authorization: "Bearer sentinel-unicode🔑" } },
    { method: "GET", body: "sentinel-body" },
    { method: "HEAD", body: new ReadableStream() },
  ]) {
    await assert.rejects(releaseFetch("GitHub", base, init), (error) => {
      assert.ok(error instanceof Error && error.cause instanceof TypeError);
      assert.match(error.cause.message, /Invalid request options or headers/);
      assert.doesNotMatch(inspect(error), /sentinel-/);
      return true;
    });
  }
  assert.equal(delay.mock.callCount(), 0);
});

await test("releaseFetch does not inspect redirect headers on a minimal success response", async (t) => {
  const response = { ok: true, json: async () => ({ data: "fixture" }) };
  const fetchCall = t.mock.method(globalThis, "fetch", async () => response);
  assert.equal(await releaseFetch("GitHub", "https://example.invalid/report"), response);
  assert.equal(fetchCall.mock.callCount(), 1);
});

await test("releaseFetch preserves a transport error after a POST has consumed its streaming body", async (t) => {
  const body = new Blob(["fixture"]).stream();
  const cause = new TypeError("transport interrupted the streaming POST");
  const fetchCall = t.mock.method(
    globalThis,
    "fetch",
    async (/** @type {unknown} */ _input, /** @type {RequestInit | undefined} */ options) => {
      assert.equal(options?.body, body);
      const reader = body.getReader();
      try {
        assert.equal((await reader.read()).done, false);
      } finally {
        reader.releaseLock();
      }
      throw cause;
    },
  );
  const options = /** @type {const} */ ({ method: "post", body, duplex: "half" });
  await assert.rejects(
    releaseFetch("GitHub", "https://example.invalid/upload", options),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, cause);
      return true;
    },
  );
  assert.equal(fetchCall.mock.callCount(), 1);
});

await test("releaseFetch HEAD retries 408 and 504, but 4xx and 500 are returned immediately", async (t) => {
  /** @type {number[]} */
  const waits = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    waits.push(delay);
  });
  /** @type {string[]} */
  const calls = [];
  const base = await localServer(t, (incoming, outgoing) => {
    const path = incoming.url ?? "";
    calls.push(`${incoming.method ?? ""} ${path}`);
    const status =
      path === "/head" ? ([408, 504, 200][calls.length - 1] ?? 500) : Number(path.slice(1));
    outgoing.writeHead(status, { "Retry-After": "12" }).end();
  });
  const head = await releaseFetch("npm", `${base}/head`, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.body, null);
  for (const status of [400, 404, 422, 500]) {
    assert.equal((await releaseFetch("npm", `${base}/${String(status)}`)).status, status);
  }
  assert.deepEqual(calls, [
    "HEAD /head",
    "HEAD /head",
    "HEAD /head",
    "GET /400",
    "GET /404",
    "GET /422",
    "GET /500",
  ]);
  assert.deepEqual(waits, [500, 1000]);
});

await test("releaseFetch removes stale compression headers on buffered GET, but retains HEAD metadata", async (t) => {
  const bytes = gzipSync("decoded response");
  const base = await localServer(t, (_incoming, outgoing) => {
    outgoing
      .writeHead(200, {
        "Content-Encoding": "gzip",
        "Content-Length": bytes.length,
        "X-Test": "preserved",
      })
      .end(bytes);
  });
  const response = await releaseFetch("GitHub", base, { attemptTimeoutMs: 5_000 });
  assert.equal(await response.text(), "decoded response");
  assert.equal(response.headers.get("content-encoding"), null);
  assert.equal(response.headers.get("content-length"), null);
  assert.equal(response.headers.get("x-test"), "preserved");
  const head = await releaseFetch("GitHub", base, { method: "HEAD", attemptTimeoutMs: 5_000 });
  assert.equal(head.body, null);
  assert.equal(head.headers.get("content-encoding"), "gzip");
  assert.equal(head.headers.get("content-length"), String(bytes.length));
});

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
  const other = await localServer(t, echoRequest);
  const base = await localServer(t, (incoming, outgoing) => {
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

await test("releaseFetch blocks public redirects to local hostnames and normalized IPv4 and IPv6 addresses", async (t) => {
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
    "127.4.5.6",
    "0x7f000001",
    "169.254.169.254",
    "0.0.0.0",
    "0.5.6.7",
    "[::1]",
    "[::]",
    "[fe80::1]",
    "[febf::1]",
    "[::ffff:127.0.0.1]",
    "[0:0:0:0:0:ffff:7f01:0203]",
    "[::ffff:a9fe:a9fe]",
    "[::ffff:0.5.6.7]",
  ]) {
    location = `https://${host}/target`;
    const before = fetchCall.mock.callCount();
    await assert.rejects(releaseFetch("npm", start), /redirect target.*local address/, host);
    assert.equal(fetchCall.mock.callCount(), before + 1, host);
  }
});

await test("releaseFetch rejects a public redirect if any resolved address is local, before fetching it", async (t) => {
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

await test("releaseFetch pins live HTTPS redirect connections to the addresses it validates", async (t) => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) =>
        entry?.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."),
    )?.address;
  if (address === undefined) {
    t.skip("Requires a non-loopback IPv4 interface for the HTTPS fixture");
    return;
  }
  t.mock.method(timers, "setTimeout", async () => {});
  const hostname = "redirect-fixture.invalid";
  const dir = mkdtempSync(join(tmpdir(), "pi-release-redirect-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const generated = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${hostname}`,
      "-addext",
      `subjectAltName=DNS:${hostname},IP:${address}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(generated.status, 0, generated.error?.message ?? generated.stderr);
  const cert = readFileSync(certPath, "utf8");
  const roots = getCACertificates();
  setDefaultCACertificates([...roots, cert]);
  t.after(() => setDefaultCACertificates(roots));
  const tls = { key: readFileSync(keyPath), cert };

  /** @param {import("node:https").Server} server */
  async function listen(server) {
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, address);
    await once(server, "listening");
    const bound = server.address();
    assert.ok(bound !== null && typeof bound !== "string");
    return bound.port;
  }

  let connections = 0;
  const target = createHttpsServer(tls, (incoming, outgoing) => {
    assert.ok(incoming.socket instanceof TLSSocket);
    outgoing.writeHead(200, "Pinned", {
      "Content-Encoding": "gzip",
      "X-Target": incoming.url ?? "",
      "X-Target-User-Agent": incoming.headers["user-agent"] ?? "",
    });
    outgoing.end(
      gzipSync(
        JSON.stringify({
          servername: incoming.socket.servername,
          encoding: incoming.headers["accept-encoding"],
        }),
      ),
    );
  });
  target.on("connection", () => connections++);
  const targetPort = await listen(target);
  const originPort = await listen(
    createHttpsServer(tls, (_incoming, outgoing) => {
      outgoing.writeHead(302, { Location: `https://${hostname}:${targetPort}/archive` }).end();
    }),
  );
  const start = `https://${address}:${originPort}/start`;
  let answers = [{ address }];
  /** @type {(import("node:dns").LookupAllOptions|undefined)[]} */
  const lookups = [];
  const lookup = t.mock.fn(
    async (
      /** @type {string} */ name,
      /** @type {import("node:dns").LookupAllOptions} */ options,
    ) => {
      assert.equal(name, hostname);
      lookups.push(options);
      return answers;
    },
  );

  for (const local of ["127.0.0.1", "169.254.169.254", "::ffff:127.0.0.1"]) {
    answers = [{ address }, { address: local }];
    await assert.rejects(releaseFetch("npm", start, { lookup }), /redirect target.*local address/);
    assert.equal(connections, 0);
  }
  answers = [{ address }];
  for (const userAgent of [undefined, "release-transport-fixture"]) {
    const headers = userAgent === undefined ? {} : new Headers({ "User-Agent": userAgent });
    const response = await releaseFetch("npm", start, { lookup, headers, attemptTimeoutMs: 3_000 });
    assert.equal(response.status, 200);
    assert.equal(response.statusText, "Pinned");
    assert.equal(response.headers.get("x-target"), "/archive");
    assert.equal(response.headers.get("x-target-user-agent"), userAgent ?? "node");
    assert.deepEqual(await response.json(), { servername: hostname, encoding: "identity" });
  }
  assert.equal(connections, 2);
  assert.equal(lookup.mock.callCount(), 5);
  assert.deepEqual(
    lookups.map((options) => options?.all),
    [true, true, true, true, true],
  );

  const caller = new AbortController();
  const reason = new Error("canceled at the socket's lookup");
  /** @type {PromiseWithResolvers<never>} */
  const pending = Promise.withResolvers();
  const canceled = releaseFetch("npm", start, {
    signal: caller.signal,
    lookup: () => {
      caller.abort(reason);
      return pending.promise;
    },
  });
  await assert.rejects(canceled, { cause: reason });
  assert.equal(connections, 2);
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

await test("releaseFetch preserves short error text only on request and cancels after at most 4 KiB", async (t) => {
  const base = await localServer(t, (_incoming, outgoing) => {
    outgoing
      .writeHead(422, { "Content-Type": "application/json" })
      .end('{"message":"not a fast forward"}');
  });
  const ordinary = await releaseFetch("GitHub", base, { method: "PATCH" });
  assert.equal(ordinary.status, 422);
  assert.equal(ordinary.bodyUsed, true);
  const optedIn = await releaseFetch("GitHub", base, { method: "PATCH", preserveErrorBody: true });
  assert.deepEqual(await optedIn.json(), { message: "not a fast forward" });
  const cancel = t.mock.fn();
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("é".repeat(3000)));
          },
          cancel,
        }),
        { status: 422, headers: { "Content-Length": "6000" } },
      ),
  );
  const bounded = await releaseFetch("GitHub", base, { preserveErrorBody: true });
  assert.equal(bounded.headers.get("content-length"), null);
  assert.equal(await bounded.text(), "é".repeat(2048));
  assert.equal(cancel.mock.callCount(), 1);
});

await test("releaseFetch preserves caller cancellation mid-flight and does not retry a stalled POST", async (t) => {
  const wait = t.mock.method(timers, "setTimeout", async () => undefined);
  const controller = new AbortController();
  const reason = new Error("caller canceled in flight");
  /** @type {string[]} */
  const requests = [];
  const base = await localServer(t, (incoming) => {
    requests.push(incoming.method ?? "");
    if (incoming.method === "GET") {
      controller.abort(reason);
    }
  });
  await assert.rejects(
    releaseFetch("GitHub", base, { signal: controller.signal, attemptTimeoutMs: 5_000 }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.cause, reason);
      return true;
    },
  );
  await assert.rejects(
    releaseFetch("GitHub", base, { method: "POST", body: "delivered once", attemptTimeoutMs: 300 }),
    (error) => {
      assert.ok(error instanceof Error && error.cause instanceof DOMException);
      assert.equal(error.cause.name, "TimeoutError");
      return true;
    },
  );
  assert.deepEqual(requests, ["GET", "POST"]);
  assert.equal(wait.mock.callCount(), 0);
});

await test("GitHub request diagnostics do not echo invalid URLs or URL credentials rejected by native fetch", () => {
  const script = new URL("../scripts/npm-version.mjs", import.meta.url).href;
  for (const [url, expected] of /** @type {const} */ ([
    [
      "https://sentinel-user:sentinel-password@example.invalid/public?token=sentinel-query#sentinel-fragment",
      /GitHub.*credentials/,
    ],
    ["https://sentinel-user:sentinel-password@[invalid?token=sentinel-query", /GitHub.*invalid/],
  ])) {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { request } from ${JSON.stringify(script)};
    try {
      await request(${JSON.stringify(url)}, {
        token: "sentinel-auth", body: { private: "sentinel-body" }, method: "POST",
      });
    } catch (error) { console.error(error); process.exitCode = 1; }
  `,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.doesNotMatch(result.stderr, /sentinel-/);
  }
});
