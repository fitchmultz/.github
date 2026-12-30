import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnCapture } from "../scripts/process.mjs";

const origin = "origin.proxy-fixture.invalid";
const target = "target.proxy-fixture.invalid";

// Proxy settings must be present at Node startup. Only the fixture's origin can resolve directly.
const client = `
import assert from "node:assert/strict";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import timers from "node:timers/promises";
import { releaseFetch } from ${JSON.stringify(new URL("../scripts/release-fetch.mjs", import.meta.url).href)};

const [start, expected] = process.argv.slice(1);
const origin = new URL(start).hostname;
const lookup = dns.lookup;
mock.method(dns, "lookup", (hostname, options, callback) => {
  lookup(hostname === origin ? "127.0.0.1" : hostname, options, callback);
});
mock.method(timers, "setTimeout", async () => {});
syncBuiltinESMExports();

const pin = mock.fn(async (hostname, options) => {
  assert.equal(hostname, ${JSON.stringify(target)});
  assert.equal(options.all, true);
  return [{ address: "8.8.8.8" }, { address: "127.0.0.1" }];
});
if (expected === "default lookup") {
  mock.method(dns.promises, "lookup", pin);
  syncBuiltinESMExports();
}
const response = releaseFetch("GitHub", start, {
  attemptTimeoutMs: 3000,
  headers: { Authorization: "origin-only", Cookie: "origin-only" },
  ...(expected === "custom lookup" ? { lookup: pin } : {}),
});
if (expected === "proxied") {
  assert.equal(await (await response).text(), "release asset");
} else {
  await assert.rejects(response, expected === "downgrade" ? /downgrade HTTPS to HTTP/ : /local address/);
  assert.equal(pin.mock.callCount(), expected.endsWith(" lookup") ? 1 : 0);
}
`;

/** @param {import("node:http").Server | import("node:https").Server} server */
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
}

await test("releaseFetch respects the native fetch proxy on each HTTPS redirect hop", async (t) => {
  using certs = mkdtempDisposableSync(join(tmpdir(), "pi-release-fetch-"));
  const key = join(certs.path, "key.pem");
  const cert = join(certs.path, "cert.pem");
  execFileSync(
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
      "/CN=*.proxy-fixture.invalid",
      "-addext",
      "subjectAltName=DNS:*.proxy-fixture.invalid",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "pipe" },
  );

  let location = "";
  /** @type {import("node:http").IncomingHttpHeaders[]} */
  const requests = [];
  const upstream = createHttpsServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    (incoming, outgoing) => {
      requests.push(incoming.headers);
      if (incoming.url === "/installer") {
        outgoing.writeHead(302, { Location: location }).end();
      } else {
        outgoing.end("release asset");
      }
    },
  );
  const proxy = createServer();
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const originPort = await listen(upstream);
  /** @type {(string | undefined)[]} */
  const tunnels = [];
  proxy.on("connect", (incoming, socket, head) => {
    tunnels.push(incoming.url);
    const upstreamSocket = connect(originPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstreamSocket.write(head);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    socket.on("error", () => upstreamSocket.destroy());
    socket.on("close", () => upstreamSocket.destroy());
    upstreamSocket.on("error", () => socket.destroy());
  });
  const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
  const baseEnv = {
    PATH: process.env["PATH"],
    NODE_EXTRA_CA_CERTS: cert,
    NODE_USE_ENV_PROXY: "1",
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
  };

  /**
   * @param {string} name
   * @param {string} result
   * @param {NodeJS.ProcessEnv} [env]
   * @param {{ redirect?: string, flags?: string[], directOrigin?: boolean }} [options]
   */
  async function check(name, result, env = {}, options = {}) {
    await t.test(name, async () => {
      requests.length = 0;
      tunnels.length = 0;
      location = options.redirect ?? `https://${target}/asset`;
      const start = `https://${origin}:${originPort}/installer`;
      const child = await spawnCapture(
        process.execPath,
        [...(options.flags ?? []), "--input-type=module", "--eval", client, start, result],
        { env: { ...baseEnv, ...env }, timeout: 10_000 },
      );
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      assert.deepEqual(tunnels, [
        ...(options.directOrigin === true ? [] : [`${origin}:${originPort}`]),
        ...(result === "proxied" ? [`${target}:443`] : []),
      ]);
      assert.equal(requests.length, result === "proxied" ? 2 : 1);
      const [first, second] = requests;
      assert.ok(first);
      assert.equal(first.authorization, "origin-only");
      assert.equal(first.cookie, "origin-only");
      assert.equal(second?.authorization, undefined);
      assert.equal(second?.cookie, undefined);
    });
  }
  await check("proxies cross-origin HTTPS redirects without forwarding credentials", "proxied", {
    HTTPS_PROXY: "http://127.0.0.1:1",
  });
  await check(
    "uses uppercase HTTP_PROXY as the HTTPS fallback with the CLI flag",
    "proxied",
    {
      NODE_USE_ENV_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      HTTP_PROXY: proxyUrl,
    },
    { flags: ["--use-env-proxy"] },
  );
  await check("honors NODE_OPTIONS proxy activation at startup", "proxied", {
    NODE_USE_ENV_PROXY: undefined,
    NODE_OPTIONS: '--title="ignores --no-use-env-proxy here" --use-env-proxy',
  });
  await check(
    "rejects IPv4 loopback even with a proxy",
    "literal",
    {},
    { redirect: "https://127.0.0.1/asset" },
  );
  await check(
    "rejects localhost even with a proxy",
    "literal",
    {},
    { redirect: "https://localhost/asset" },
  );
  await check(
    "rejects a downgrade even with a proxy",
    "downgrade",
    {},
    { redirect: `http://${target}/asset` },
  );
  await check("keeps DNS pinning with a matching NO_PROXY domain and port", "default lookup", {
    NO_PROXY: "192.0.2.1:443, .PROXY-FIXTURE.INVALID:443",
  });
  await check("proxies when the no_proxy port does not match", "proxied", {
    no_proxy: `${target}:8443`,
    NO_PROXY: "*",
  });
  await check(
    "keeps DNS pinning with no_proxy=*",
    "default lookup",
    {
      no_proxy: "*",
    },
    { directOrigin: true },
  );
  await check(
    "keeps DNS pinning when environment proxy support is disabled",
    "default lookup",
    {
      NODE_USE_ENV_PROXY: undefined,
    },
    { directOrigin: true },
  );
  await check(
    "keeps DNS pinning when the CLI flag overrides environment activation",
    "default lookup",
    { NODE_OPTIONS: "--use-env-proxy" },
    { directOrigin: true, flags: ["--no-use-env-proxy"] },
  );
  await check("honors an explicit redirect lookup even with a proxy", "custom lookup");
});
