import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates, TLSSocket } from "node:tls";
import { gzipSync } from "node:zlib";
import { releaseFetch } from "../scripts/release-fetch.mjs";
import { createTlsCert, listen, nonLoopbackIPv4 } from "./fixtures/http.mjs";

await test("releaseFetch connects to a validated address with the redirect hostname as TLS identity", async (t) => {
  const address = nonLoopbackIPv4();
  if (address === undefined) {
    t.skip("Requires a non-loopback IPv4 interface for the HTTPS fixture");
    return;
  }
  t.mock.method(timers, "setTimeout", async () => {});
  const hostname = "redirect-fixture.invalid";
  const dir = mkdtempSync(join(tmpdir(), "pi-release-redirect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { key, cert } = createTlsCert(dir, hostname, `DNS:${hostname},IP:${address}`);
  const roots = getCACertificates();
  setDefaultCACertificates([...roots, cert]);
  t.after(() => setDefaultCACertificates(roots));
  const tls = { key, cert };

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
  const targetPort = await listen(t, target, address);
  const originPort = await listen(
    t,
    createHttpsServer(tls, (_incoming, outgoing) => {
      outgoing.writeHead(302, { Location: `https://${hostname}:${targetPort}/archive` }).end();
    }),
    address,
  );
  const start = `https://${address}:${originPort}/start`;
  let answers = [{ address }];
  /** @type {(import("node:dns").LookupAllOptions | undefined)[]} */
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
