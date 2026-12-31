import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

/** @param {import("node:test").TestContext} t @param {import("node:http").Server | import("node:https").Server} server @param {string} [host] @returns {Promise<number>} */
export async function listen(t, server, host = "127.0.0.1") {
  t.after(
    () =>
      new Promise((resolve, reject) => {
        server.close((error) => {
          if (error !== undefined) {
            reject(error);
          } else {
            resolve(undefined);
          }
        });
        server.closeAllConnections();
      }),
  );
  server.listen(0, host);
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return address.port;
}

/** @param {import("node:test").TestContext} t @param {import("node:http").RequestListener} handler @returns {Promise<string>} */
export async function serveHttp(t, handler) {
  return `http://127.0.0.1:${await listen(t, createServer(handler), "127.0.0.1")}`;
}

/** @param {string} dir @param {string} cn @param {string} san @returns {{ keyPath: string, certPath: string, key: Buffer, cert: string }} */
export function createTlsCert(dir, cn, san) {
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");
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
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=${san}`,
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { timeout: 10_000, stdio: "pipe" },
  );
  return {
    keyPath,
    certPath,
    key: readFileSync(keyPath),
    cert: readFileSync(certPath, "utf8"),
  };
}

/** @returns {string | undefined} */
export function nonLoopbackIPv4() {
  return Object.values(networkInterfaces())
    .flat()
    .find(
      (entry) =>
        entry?.family === "IPv4" && !entry.internal && !entry.address.startsWith("169.254."),
    )?.address;
}
