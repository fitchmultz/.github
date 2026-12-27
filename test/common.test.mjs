import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  awaitsFirstPublication,
  concurrently,
  entryFromManifest,
  fleetLanes,
  isolatedEnvironment,
  publishedMetadata,
  runnerPlatform,
  spawnCapture,
} from "../scripts/common.mjs";

await test("runnerPlatform maps Linux and macOS lanes and rejects unsupported platforms", () => {
  assert.equal(runnerPlatform("ubuntu-latest"), "linux");
  assert.equal(runnerPlatform("macos-latest"), "darwin");
  for (const os of ["windows-latest", "win32", "freebsd"]) {
    assert.throws(() => runnerPlatform(os), { message: `Unsupported runner OS: ${os}` });
  }
});

await test("isolation paths preserve one filesystem identity through directory aliases", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-isolation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, "target");
  const alias = join(root, "alias");
  mkdirSync(target);
  symlinkSync(target, alias, "dir");
  const env = isolatedEnvironment(join(alias, "new-root"));
  assert.ok(env.HOME !== undefined && env.TMPDIR !== undefined);
  assert.equal(env.HOME, realpathSync.native(env.HOME));
  assert.equal(env.TMPDIR, realpathSync.native(env.TMPDIR));
  assert.equal(env.USERPROFILE, env.HOME);
  assert.equal(env.TMP, env.TMPDIR);
  assert.equal(env.TEMP, env.TMPDIR);
});

await test("isolatedEnvironment forwards host proxy configuration without leaking unrelated env vars", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-proxy-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keys = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "NODE_USE_ENV_PROXY",
    "UNRELATED_SECRET",
  ];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
  process.env.HTTP_PROXY = "http://192.168.122.1:3128";
  process.env.HTTPS_PROXY = "http://192.168.122.1:3128";
  process.env.NO_PROXY = "localhost,127.0.0.1,::1";
  process.env.http_proxy = "http://192.168.122.1:3128";
  process.env.https_proxy = "http://192.168.122.1:3128";
  process.env.no_proxy = "localhost,127.0.0.1,::1";
  process.env.NODE_USE_ENV_PROXY = "1";
  process.env.UNRELATED_SECRET = "must-not-leak";
  const env = isolatedEnvironment(join(root, "iso"));
  assert.equal(env.HTTP_PROXY, "http://192.168.122.1:3128");
  assert.equal(env.HTTPS_PROXY, "http://192.168.122.1:3128");
  assert.equal(env.NO_PROXY, "localhost,127.0.0.1,::1");
  assert.equal(env.http_proxy, "http://192.168.122.1:3128");
  assert.equal(env.https_proxy, "http://192.168.122.1:3128");
  assert.equal(env.no_proxy, "localhost,127.0.0.1,::1");
  assert.equal(env.NODE_USE_ENV_PROXY, "1");
  assert.equal(env.UNRELATED_SECRET, undefined);
});

const scoped = {
  repo: "pi-mcp-adapter",
  npmPackage: "@fitchmultz/pi-mcp-adapter",
  npmRelease: "automatic",
};
const unscoped = { repo: "pi-oracle", npmPackage: "pi-oracle", npmRelease: "automatic" };

await test("only an explicitly bootstrapping owned channel may await its first publication", () => {
  const pending = { ...scoped, npmBootstrap: true };
  assert.equal(awaitsFirstPublication(scoped), false);
  assert.equal(awaitsFirstPublication(pending), true);
  assert.equal(awaitsFirstPublication({ ...pending, npmRelease: "off" }), false);
  assert.equal(awaitsFirstPublication({ ...unscoped, npmBootstrap: true }), false);
  assert.equal(
    awaitsFirstPublication({ ...pending, npmPackage: "@someone/pi-mcp-adapter" }),
    false,
  );
  assert.equal(awaitsFirstPublication(pending, "pi-mcp-adapter"), false);
  assert.equal(awaitsFirstPublication(undefined, "@fitchmultz/pi-mcp-adapter"), false);
});

await test("published metadata normalizes npm records and permits only an owned first-publication 404", (t) => {
  const bin = mkdtempSync(join(tmpdir(), "pi-fake-npm-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const npm = join(bin, "npm");
  /** @param {string} body */
  const fake = (body) => {
    writeFileSync(npm, `#!/bin/sh\n${body}\n`);
    chmodSync(npm, 0o755);
  };
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` };
  fake(
    `echo '{"error":{"code":"E404","summary":"Not Found"}}'; echo 'npm error code E404' >&2; exit 1`,
  );
  for (const repo of ["pi-subagents", "pi-mcp-adapter", "pi-apply-edits"]) {
    assert.throws(
      () => publishedMetadata({ ...scoped, repo, npmPackage: `@fitchmultz/${repo}` }, [], { env }),
      /npm exited 1/,
    );
  }
  assert.equal(publishedMetadata({ ...scoped, npmBootstrap: true }, [], { env }), null);
  assert.throws(() => publishedMetadata(unscoped, [], { env }), /npm exited 1/);
  fake(`echo 'npm error code ETIMEDOUT' >&2; exit 1`);
  assert.throws(() => publishedMetadata(scoped, [], { env }), /npm exited 1/);
  const record = {
    name: "@fitchmultz/pi-mcp-adapter",
    version: "1.2.3",
    repository: { url: "git+https://github.com/fitchmultz/pi-mcp-adapter.git" },
    dist: { integrity: "sha512-fixture" },
  };
  // npm 11 emits an object; the independently observed npm 12.2.0 view response is a singleton array.
  for (const metadata of [record, [record]]) {
    fake(`echo '${JSON.stringify(metadata)}'`);
    assert.deepEqual(publishedMetadata(scoped, [], { env }), record);
  }
  for (const metadata of [
    null,
    "metadata",
    1,
    [],
    [record, record],
    [null],
    [[record]],
    {},
    { ...record, name: "@someone/pi-mcp-adapter" },
    { ...record, version: "latest" },
    { ...record, version: undefined },
    { ...record, repository: {} },
    { ...record, dist: {} },
  ]) {
    fake(`echo '${JSON.stringify(metadata)}'`);
    assert.throws(() => publishedMetadata(scoped, [], { env }), /Invalid published npm metadata/);
  }
  fake(`echo '{not json}'`);
  assert.throws(() => publishedMetadata(scoped, [], { env }), SyntaxError);
});

await test("fleetLanes resolves diagonal defaults, explicit full matrices, and macOS Node 26 extra platforms", () => {
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }), [
    { os: "ubuntu-latest", node: "24", host: "official", label: "official" },
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }, "fork"), [
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(
    fleetLanes({
      repo: "complex",
      kind: "extension",
      nodes: ["24", "26"],
      extraPlatforms: ["macos-latest"],
    }),
    [
      { os: "ubuntu-latest", node: "24", host: "official", label: "official" },
      { os: "ubuntu-latest", node: "24", host: "fork", label: "fork" },
      { os: "ubuntu-latest", node: "26", host: "official", label: "official" },
      { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
      { os: "macos-latest", node: "26", host: "official", label: "official" },
      { os: "macos-latest", node: "26", host: "fork", label: "fork" },
    ],
  );
  assert.deepEqual(
    entryFromManifest("ext", { pi: { extensions: ["./index.ts"], skills: ["./skills"] } }),
    { repo: "ext", kind: "extension" },
  );
  assert.deepEqual(entryFromManifest("skills", { pi: { skills: ["./skills"] } }), {
    repo: "skills",
    kind: "assets",
  });
  assert.deepEqual(
    entryFromManifest("mac", { os: ["darwin"], pi: { extensions: ["./index.ts"] } }),
    { repo: "mac", kind: "extension", os: "macos-latest" },
  );
});

await test("concurrently captures synchronous throws and replays every buffered output", async () => {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  /** @type {import("../scripts/common.mjs").Reporter} */
  const reporter = {
    write: async (text) => {
      stdout.push(text);
    },
    log: async (line) => {
      stdout.push(`${line}\n`);
    },
    error: async (text) => {
      stderr.push(text);
    },
    errorLine: async (line) => {
      stderr.push(`${line}\n`);
    },
  };
  const thrown = new Error("synchronous task failure");
  await assert.rejects(
    concurrently(reporter, [
      async (output) => {
        await output.log("first");
        return "first";
      },
      () => {
        throw thrown;
      },
      async (output) => {
        await output.error("third-error");
        throw new Error("asynchronous task failure");
      },
    ]),
    (error) => error === thrown,
  );
  assert.deepEqual(stdout, ["first\n"]);
  assert.deepEqual(stderr, ["third-error"]);
});

await test("spawnCapture fails with a bounded error above the 64 MiB subprocess output limit", async () => {
  const chunkSize = 256 * 1024;
  const result = await spawnCapture(process.execPath, [
    "-e",
    `const chunk = "x".repeat(${String(chunkSize)}); for (let index = 0; index < 257; index += 1) process.stdout.write(chunk);`,
  ]);
  assert.ok(result.error !== undefined);
  assert.match(result.error.message, /maxBuffer/);
  assert.equal(result.status, null);
  assert.ok(result.stdout.length <= 64 * 1024 * 1024);
  assert.ok(result.stdout.length > 0);
});
