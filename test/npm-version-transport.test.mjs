import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import timers from "node:timers/promises";
import { inspect } from "node:util";
import { fileURLToPath } from "node:url";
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
    attemptTimeoutMs: 100,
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
