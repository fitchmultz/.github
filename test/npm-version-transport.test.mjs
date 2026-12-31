import assert from "node:assert/strict";
import test from "node:test";
import timers from "node:timers/promises";
import { inspect } from "node:util";
import { gzipSync } from "node:zlib";
import { releaseFetch } from "../scripts/release-fetch.mjs";
import { serveHttp } from "./fixtures/http.mjs";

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
  const base = await serveHttp(t, (incoming, outgoing) => {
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

await test("releaseFetch honors numeric and HTTP-date Retry-After within the 30s wait budget", async (t) => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.method(Date, "now", () => now);
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  let status = 503;
  /** @type {string | undefined} */
  let retryAfter;
  let attempts = 0;
  let persistent = false;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (persistent || attempts === 1) {
      return new Response("retry", {
        status,
        headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
      });
    }
    return Response.json({ ok: true });
  });

  for (const [label, code, header, expectedDelay] of /** @type {const} */ ([
    ["429 integer seconds", 429, "2", 2_000],
    ["503 fractional seconds", 503, "1.5", 1_500],
    ["exact 30s numeric budget", 503, "30", 30_000],
    ["IMF-fixdate", 503, new Date(now + 3_000).toUTCString(), 3_000],
    ["past HTTP-date", 503, new Date(now - 3_000).toUTCString(), 0],
    ["exact 30s HTTP-date budget", 503, new Date(now + 30_000).toUTCString(), 30_000],
    ["RFC 850 date", 429, "Thursday, 01-Jan-26 00:00:02 GMT", 2_000],
    ["asctime space-padded", 503, "Thu Jan  1 00:00:02 2026", 2_000],
    ["asctime zero-padded", 503, "Thu Jan 01 00:00:02 2026", 2_000],
    ["missing header", 429, undefined, 500],
    ["invalid non-date", 503, "not-a-date", 500],
    ["negative seconds", 503, "-5", 500],
    ["signed seconds", 503, "+5", 500],
    ["comma list", 503, "2, 5", 500],
    ["impossible calendar day", 503, "Sat, 29 Feb 2025 00:00:02 GMT", 500],
    ["impossible clock hour", 503, "Thu, 01 Jan 2026 24:00:00 GMT", 500],
    ["wrong weekday", 503, "Fri, 01 Jan 2026 00:00:02 GMT", 500],
    ["five-digit year", 503, "Sat, 01 Jan 10000 00:00:00 GMT", 500],
    ["ISO-8601 date", 503, "2026-01-01T00:00:02Z", 500],
    ["numeric exceeds 30s budget", 429, "60", null],
    ["date exceeds 30s budget", 503, new Date(now + 60_000).toUTCString(), null],
  ])) {
    status = code;
    retryAfter = header;
    attempts = 0;
    delays.length = 0;
    const response = await releaseFetch("GitHub", "https://example.invalid/retry-after");
    if (expectedDelay === null) {
      assert.equal(response.status, code, label);
      assert.equal(attempts, 1, label);
      assert.deepEqual(delays, [], label);
    } else {
      assert.equal(response.status, 200, label);
      assert.equal(attempts, 2, label);
      assert.deepEqual(delays, [expectedDelay], label);
    }
  }

  persistent = true;
  status = 503;
  retryAfter = "10";
  attempts = 0;
  delays.length = 0;
  const response = await releaseFetch("GitHub", "https://example.invalid/cumulative");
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
  const base = await serveHttp(t, (_incoming, outgoing) => {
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

  const response = await releaseFetch("GitHub", `${base}/stalled-body`, {
    attemptTimeoutMs: 300,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, attempts: 2 });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [500]);
});

await test("releaseFetch rejects with the caller timeout reason when aborted during backoff", async (t) => {
  let requests = 0;
  const base = await serveHttp(t, (_incoming, outgoing) => {
    requests++;
    outgoing.writeHead(503, { "Content-Type": "text/plain", "Retry-After": "1" });
    outgoing.end("unavailable");
  });
  const timeoutError = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const controller = new AbortController();
  t.mock.method(timers, "setTimeout", async () => {
    controller.abort(timeoutError);
    throw new DOMException("The operation was aborted", "AbortError");
  });
  await assert.rejects(
    releaseFetch("npm", `${base}/backoff`, {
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
  for (const attemptTimeoutMs of [0, -1, Infinity, Number.NaN, 0.5, 2_147_483_648]) {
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
  const base = await serveHttp(t, (incoming, outgoing) => {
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
  const base = await serveHttp(t, (_incoming, outgoing) => {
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

await test("releaseFetch preserves short error text only on request and cancels after at most 4 KiB", async (t) => {
  const base = await serveHttp(t, (_incoming, outgoing) => {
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
  const base = await serveHttp(t, (incoming) => {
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
