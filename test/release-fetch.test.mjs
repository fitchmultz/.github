import assert from "node:assert/strict";
import { mkdtempDisposableSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { spawnCapture } from "../scripts/process.mjs";
import { createTlsCert, listen } from "./fixtures/http.mjs";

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

const [base, stepsJson] = process.argv.slice(1);
const origin = new URL(base).hostname;
const lookup = dns.lookup;
mock.method(dns, "lookup", (hostname, options, callback) => {
  lookup(hostname === origin ? "127.0.0.1" : hostname, options, callback);
});
mock.method(timers, "setTimeout", async () => {});

const makePin = () =>
  mock.fn(async (hostname, options) => {
    assert.equal(hostname, ${JSON.stringify(target)});
    assert.equal(options.all, true);
    return [{ address: "8.8.8.8" }, { address: "127.0.0.1" }];
  });
const defaultPin = makePin();
mock.method(dns.promises, "lookup", defaultPin);
syncBuiltinESMExports();

for (const step of JSON.parse(stepsJson)) {
  if (step.env) {
    for (const [key, value] of Object.entries(step.env)) {
      if (value === null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
  defaultPin.mock.resetCalls();
  const customPin = makePin();
  const start = new URL("/installer", base);
  start.searchParams.set("to", step.redirect ?? "https://${target}/asset");
  const response = releaseFetch("GitHub", start, {
    attemptTimeoutMs: 3000,
    headers: { Authorization: "origin-only", Cookie: "origin-only" },
    ...(step.mode === "custom lookup" ? { lookup: customPin } : {}),
  });
  if (step.mode === "proxied") {
    assert.equal(await (await response).text(), "release asset");
    assert.equal(defaultPin.mock.callCount(), 0);
  } else {
    await assert.rejects(
      response,
      step.mode === "downgrade" ? /downgrade HTTPS to HTTP/ : /local address/,
    );
    assert.equal(defaultPin.mock.callCount(), step.mode === "default lookup" ? 1 : 0);
    assert.equal(customPin.mock.callCount(), step.mode === "custom lookup" ? 1 : 0);
  }
}
`;

await test("releaseFetch respects the native fetch proxy on each HTTPS redirect hop", async (t) => {
  using certs = mkdtempDisposableSync(join(tmpdir(), "pi-release-fetch-"));
  const { certPath, key, cert } = createTlsCert(
    certs.path,
    "*.proxy-fixture.invalid",
    "DNS:*.proxy-fixture.invalid",
  );

  /** @type {{ pathname: string, headers: import("node:http").IncomingHttpHeaders }[]} */
  const requests = [];
  const upstream = createHttpsServer({ key, cert }, (incoming, outgoing) => {
    const url = new URL(incoming.url ?? "/", "https://upstream.invalid");
    requests.push({ pathname: url.pathname, headers: incoming.headers });
    if (url.pathname === "/installer") {
      const location = url.searchParams.get("to");
      assert.ok(location !== null);
      outgoing.writeHead(302, { Location: location, Connection: "close" }).end();
    } else {
      outgoing.writeHead(200, { Connection: "close" }).end("release asset");
    }
  });
  const originPort = await listen(t, upstream);

  /** @type {Set<import("node:stream").Duplex>} */
  const upgradedSockets = new Set();
  t.after(() => {
    for (const socket of upgradedSockets) {
      socket.destroy();
    }
  });
  const proxy = createServer();
  /** @type {(string | undefined)[]} */
  const tunnels = [];
  proxy.on("connect", (incoming, socket, head) => {
    tunnels.push(incoming.url);
    upgradedSockets.add(socket);
    const upstreamSocket = connect(originPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstreamSocket.write(head);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    upgradedSockets.add(upstreamSocket);
    const cleanup = () => {
      upgradedSockets.delete(socket);
      upgradedSockets.delete(upstreamSocket);
    };
    socket.on("error", () => upstreamSocket.destroy());
    socket.on("close", () => {
      upstreamSocket.destroy();
      cleanup();
    });
    upstreamSocket.on("error", () => socket.destroy());
    upstreamSocket.on("close", cleanup);
  });
  const proxyUrl = `http://127.0.0.1:${await listen(t, proxy)}`;
  const baseUrl = `https://${origin}:${originPort}`;
  const baseEnv = {
    PATH: process.env["PATH"],
    NODE_EXTRA_CA_CERTS: certPath,
    NODE_USE_ENV_PROXY: "1",
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
  };

  /**
   * @typedef {{
   *   mode: "proxied" | "literal" | "downgrade" | "default lookup" | "custom lookup",
   *   redirect?: string,
   *   directOrigin?: boolean,
   *   env?: Record<string, string | null>,
   * }} Step
   */

  /**
   * @param {string} name
   * @param {readonly Step[]} steps
   * @param {NodeJS.ProcessEnv} [env]
   * @param {readonly string[]} [flags]
   */
  async function runProfile(name, steps, env = {}, flags = []) {
    await t.test(name, async () => {
      requests.length = 0;
      tunnels.length = 0;
      const child = await spawnCapture(
        process.execPath,
        [...flags, "--input-type=module", "--eval", client, baseUrl, JSON.stringify(steps)],
        { env: { ...baseEnv, ...env }, timeout: 10_000 },
      );
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      const expectedTunnels = steps.flatMap((step) => [
        ...(step.directOrigin === true ? [] : [`${origin}:${originPort}`]),
        ...(step.mode === "proxied" ? [`${target}:443`] : []),
      ]);
      assert.deepEqual(tunnels, expectedTunnels);
      const expectedRequests = steps.flatMap((step) =>
        step.mode === "proxied" ? ["/installer", "/asset"] : ["/installer"],
      );
      assert.deepEqual(
        requests.map((request) => request.pathname),
        expectedRequests,
      );
      for (const request of requests) {
        if (request.pathname === "/installer") {
          assert.equal(request.headers.authorization, "origin-only");
          assert.equal(request.headers.cookie, "origin-only");
        } else {
          assert.equal(request.headers.authorization, undefined);
          assert.equal(request.headers.cookie, undefined);
        }
      }
    });
  }

  // Cases sharing the default startup proxy configuration run inside one child process.
  await runProfile(
    "proxies redirects, strips credentials, enforces SSRF/downgrade guards, and honors NO_PROXY and custom lookup",
    [
      { mode: "proxied" },
      { mode: "literal", redirect: "https://127.0.0.1/asset" },
      { mode: "literal", redirect: "https://localhost/asset" },
      { mode: "downgrade", redirect: `http://${target}/asset` },
      { mode: "custom lookup" },
      {
        mode: "default lookup",
        env: { NO_PROXY: "192.0.2.1:443, .PROXY-FIXTURE.INVALID:443" },
      },
      {
        mode: "proxied",
        env: { no_proxy: `${target}:8443`, NO_PROXY: "*" },
      },
      {
        mode: "default lookup",
        directOrigin: true,
        env: { no_proxy: "*", NO_PROXY: null },
      },
    ],
    { HTTPS_PROXY: "http://127.0.0.1:1" },
  );

  // Startup-only proxy activation flags and fallbacks.
  await runProfile(
    "uses uppercase HTTP_PROXY as the HTTPS fallback with the CLI flag",
    [{ mode: "proxied" }],
    {
      NODE_USE_ENV_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      HTTP_PROXY: proxyUrl,
    },
    ["--use-env-proxy"],
  );
  await runProfile("honors NODE_OPTIONS proxy activation at startup", [{ mode: "proxied" }], {
    NODE_USE_ENV_PROXY: undefined,
    NODE_OPTIONS: '--title="ignores --no-use-env-proxy here" --use-env-proxy',
  });
  await runProfile(
    "keeps DNS pinning when environment proxy support is disabled",
    [{ mode: "default lookup", directOrigin: true }],
    { NODE_USE_ENV_PROXY: undefined },
  );
  await runProfile(
    "keeps DNS pinning when the CLI flag overrides environment activation",
    [{ mode: "default lookup", directOrigin: true }],
    { NODE_OPTIONS: "--use-env-proxy" },
    ["--no-use-env-proxy"],
  );
});
