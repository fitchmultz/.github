import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { deflateSync, gzipSync } from "node:zlib";
import { releaseFetch } from "../scripts/release-fetch.mjs";
import { createTlsCert, listen, nonLoopbackIPv4 } from "./fixtures/http.mjs";

await test("pinned redirects accept zero-byte compressed bodies and use undotted TLS SNI", async (t) => {
  const address = nonLoopbackIPv4();
  if (address === undefined) {
    t.skip("Requires a non-loopback IPv4 interface for the pinned redirect fixture");
    return;
  }
  const hostname = "coverage-redirect.invalid";
  using dir = mkdtempDisposableSync(join(tmpdir(), "pi-coverage-tls-"));
  const { key, cert } = createTlsCert(dir.path, hostname, `DNS:${hostname}`);
  const roots = getCACertificates();
  setDefaultCACertificates([...roots, cert]);
  t.after(() => setDefaultCACertificates(roots));

  const stalledClosed = Promise.withResolvers();
  const target = createHttpsServer({ key, cert }, (incoming, response) => {
    const path = incoming.url ?? "/";
    if (path === "/stacked") {
      assert.ok(incoming.socket instanceof TLSSocket);
      response.writeHead(200, { "Content-Encoding": "gzip, deflate" });
      response.end(deflateSync(gzipSync(String(incoming.socket.servername))));
    } else if (path === "/truncated") {
      response.writeHead(200, { "Content-Encoding": "gzip" });
      response.end(gzipSync("incomplete gzip").subarray(0, -1));
    } else if (path === "/stalled") {
      response.once("close", () => stalledClosed.resolve(undefined));
      response.writeHead(200, { "Content-Encoding": "gzip" }).flushHeaders();
    } else {
      const [encoding, framing] = path.slice(1).split("/");
      response.setHeader("Content-Encoding", encoding ?? "");
      if (framing === "chunked") {
        response.setHeader("Transfer-Encoding", "chunked");
      } else if (framing === "close") {
        response.useChunkedEncodingByDefault = false;
        response.setHeader("Connection", "close");
      } else {
        response.setHeader("Content-Length", "0");
      }
      response.writeHead(200).end();
    }
  });
  const targetPort = await listen(t, target, address);
  const origin = createServer((incoming, response) => {
    const path = incoming.url ?? "/";
    const host = path === "/stacked" ? `${hostname}.` : hostname;
    response.writeHead(302, { Location: `https://${host}:${targetPort}${path}` }).end();
  });
  const originPort = await listen(t, origin, address);

  const fetchPath = (
    /** @type {string} */ path,
    dnsName = hostname,
    signal = AbortSignal.timeout(3_000),
  ) =>
    releaseFetch("GitHub", `http://${address}:${originPort}/${path}`, {
      signal,
      lookup: async (name) => {
        assert.equal(name, dnsName);
        return [{ address }];
      },
    });

  await t.test("compressed zero-byte bodies do not reach the decoder", async () => {
    for (const encoding of ["gzip", "deflate", "br"]) {
      const response = await fetchPath(encoding);
      assert.equal(await response.text(), "", encoding);
      assert.equal(response.headers.has("content-encoding"), false);
      assert.equal(response.headers.has("content-length"), false);
    }
  });

  await t.test("zero-byte compressed bodies without a content length decode as empty", async () => {
    const chunked = await fetchPath("gzip/chunked");
    assert.equal(chunked.headers.get("transfer-encoding"), "chunked");
    assert.equal(await chunked.text(), "");
    const closeDelimited = await fetchPath("gzip/close");
    assert.equal(closeDelimited.headers.has("transfer-encoding"), false);
    assert.equal(await closeDelimited.text(), "");
  });

  await t.test("a nonempty truncated gzip still reports a decompression error", async () => {
    const response = await fetchPath("truncated");
    await assert.rejects(response.text(), { code: "Z_BUF_ERROR" });
  });

  await t.test(
    "canceling before compressed bytes arrive closes the socket",
    { timeout: 3_000 },
    async () => {
      const response = await fetchPath("stalled", hostname, new AbortController().signal);
      assert.ok(response.body);
      await response.body.cancel();
      await stalledClosed.promise;
    },
  );

  await t.test(
    "DNS keeps the trailing dot, SNI strips it, and stacked encodings still decode",
    async () => {
      const response = await fetchPath("stacked", `${hostname}.`);
      assert.equal(await response.text(), hostname);
    },
  );
});

await test("non-retried HTTP error honors caller abort during body discard", async (t) => {
  const controller = new AbortController();
  const reason = new Error("Canceled during HTTP error body discard");
  const discard = t.mock.fn(() => controller.abort(reason));
  const fetch = t.mock.fn(
    async () => new Response(new ReadableStream({ cancel: discard }), { status: 404 }),
  );
  const url = "https://example.invalid/commit?signature=private-token";
  await assert.rejects(releaseFetch("GitHub", url, { fetch, signal: controller.signal }), {
    message: "GitHub GET https://example.invalid/commit: transport failed",
    cause: reason,
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(discard.mock.callCount(), 1);
});

await test("already-aborted signal passes through without starting an attempt timer", async (t) => {
  const reason = new Error("Canceled before fetch");
  const signal = AbortSignal.abort(reason);
  const fetch = t.mock.fn(
    async (
      /** @type {string | URL | Request} */ _url,
      /** @type {RequestInit | undefined} */ init,
    ) => {
      assert.equal(init?.signal, signal);
      init.signal.throwIfAborted();
      assert.fail("Fetch received a live signal");
    },
  );
  const timeout = t.mock.method(AbortSignal, "timeout", () =>
    assert.fail("Started an attempt timer"),
  );
  await assert.rejects(
    releaseFetch("GitHub", "https://example.invalid/commit", {
      fetch,
      signal,
      attemptTimeoutMs: 100,
    }),
    { cause: reason },
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(timeout.mock.callCount(), 0);
});
