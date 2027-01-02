import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { watch } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { prepareHost, resolveHostTargets, verifyForkArtifact } from "../scripts/hosts.mjs";
import { readObject, sha256, sha256Hex, sha512Sri } from "../scripts/json-io.mjs";
import { codingAgent, NPM_REGISTRY } from "../scripts/npm-registry.mjs";
import { officialRelease, resolveOfficialHost } from "../scripts/official-installer.mjs";
import { string } from "../scripts/validation.mjs";
import { FORK_INSTALL_FILES, isolatedEnvironment } from "../scripts/workspace.mjs";
import { officialHost } from "./fixtures/official-host.mjs";

const sourceLock = `https://raw.githubusercontent.com/earendil-works/pi/${"a".repeat(40)}/packages/coding-agent/install-lock/package-lock.json`;
const mainUrl = "https://api.github.com/repos/fitchmultz/pi/commits/main";
const tokenlessVersion = "9.8.7";
const releasePage = `https://github.com/earendil-works/pi/releases/tag/v${tokenlessVersion}`;
const releaseSumsUrl = `https://github.com/earendil-works/pi/releases/download/v${tokenlessVersion}/SHA256SUMS`;
const tagRef = `refs/tags/v${tokenlessVersion}`;
const tagSha = "a".repeat(40);

/** @param {string} name @param {Record<string, string>} [dependencies] */
const metadata = (name, dependencies = {}) => ({
  name,
  version: "0.86.1",
  dependencies,
  dist: { integrity: "sha512-fixture", tarball: `https://registry.npmjs.org/${name}/fixture.tgz` },
});

/** @param {string} path @param {unknown} value */
const writeFixtureJson = (path, value) => writeFileSync(path, `${JSON.stringify(value)}\n`);

/** @param {import("node:test").TestContext} t @param {string} dir @param {string} output */
function mockOfficialGit(t, dir, output) {
  writeFileSync(
    join(dir, "git"),
    `#!/bin/sh
set -eu
test "$GIT_TERMINAL_PROMPT" = 0
test "$#" = 5
test "$1" = ls-remote
test "$2" = --tags
test "$3" = https://github.com/earendil-works/pi.git
test "$4" = '${tagRef}'
test "$5" = '${tagRef}^{}'
if test -n "\${PI_TEST_GIT_ATTEMPTS:-}"; then
  read -r attempts < "$PI_TEST_GIT_ATTEMPTS"
  attempts=$((attempts + 1))
  printf '%s\\n' "$attempts" > "$PI_TEST_GIT_ATTEMPTS"
  if test "$attempts" -le "$PI_TEST_GIT_FAILURES"; then
    printf '%s' "$PI_TEST_GIT_STDERR" >&2
    exit 128
  fi
fi
if test -n "\${PI_TEST_GIT_STARTED:-}"; then
  : > "$PI_TEST_GIT_STARTED"
  exec /bin/sleep 10
fi
printf '%s' "$PI_TEST_TAG_OUTPUT"
`,
    { mode: 0o755 },
  );
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...process.env,
    PATH: dir,
    GIT_TERMINAL_PROMPT: "1",
    PI_TEST_TAG_OUTPUT: output,
  };
  t.mock.property(process, "env", env);
  return env;
}

await test("tokenless installer requires an exact stable version before touching the cache or network", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-version-"));
  const cachePath = join(root.path, "installer.json");
  const cacheSha256 = "a".repeat(64);
  const fetch = t.mock.method(globalThis, "fetch", () => new Response(null, { status: 404 }));
  const cacheRead = t.mock.method(fs, "readFileSync");
  const cacheWrite = t.mock.method(fs, "writeFileSync");
  syncBuiltinESMExports();
  try {
    for (const version of [undefined, "latest", "^1.2.3", "1.2.3-rc.1"]) {
      await assert.rejects(
        resolveOfficialHost(version, { tokenless: true, cachePath, cacheSha256 }),
        /Tokenless official installer resolution requires an exact stable Pi version/,
      );
    }
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(cacheRead.mock.callCount(), 0);
    assert.equal(cacheWrite.mock.callCount(), 0);
    assert.ok(!existsSync(cachePath));
  } finally {
    cacheRead.mock.restore();
    cacheWrite.mock.restore();
    syncBuiltinESMExports();
  }
});

await test("tokenless installer peels annotated tags and writes the same cache as authenticated resolution", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-cache-"));
  const env = mockOfficialGit(
    t,
    root.path,
    `${"b".repeat(40)}\t${tagRef}\n${tagSha}\t${tagRef}^{}\n`,
  );
  env["GH_TOKEN"] = "fixture-token";
  const fixture = officialHost(tokenlessVersion, "chained tags");
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    (/** @type {string} */ url, /** @type {RequestInit | undefined} */ init) => {
      if (url.startsWith("https://api.github.com/")) {
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-token");
      }
      return fixture(url);
    },
  );
  const hostedPath = join(root.path, "hosted.json");
  const hosted = await resolveOfficialHost(tokenlessVersion, { cachePath: hostedPath });
  const hostedRequests = fetch.mock.calls.map(({ arguments: [url] }) => string(url));
  assert.ok(hostedRequests.some((url) => url.startsWith("https://api.github.com/")));
  assert.equal(hostedRequests.filter((url) => url === releaseSumsUrl).length, 1);
  fetch.mock.resetCalls();
  // The REST header builder rejects this value if the tokenless path calls it.
  env["GH_TOKEN"] = "\n";
  const cachePath = join(root.path, "tokenless.json");
  const tokenless = await resolveOfficialHost(tokenlessVersion, { cachePath, tokenless: true });
  const requests = fetch.mock.calls.map(({ arguments: [url] }) => string(url));
  assert.ok(requests.every((url) => !url.startsWith("https://api.github.com/")));
  assert.equal(requests.filter((url) => url === releaseSumsUrl).length, 1);
  assert.ok(requests.includes(sourceLock));
  assert.equal(tokenless.installer.provenance.sourceRef, tagSha);
  assert.equal(tokenless.installer.provenance.releaseUrl, releasePage);
  assert.deepEqual(readFileSync(cachePath), readFileSync(hostedPath));
  assert.equal(tokenless.cacheSha256, sha256(cachePath));
  assert.deepEqual(tokenless, hosted);

  fetch.mock.resetCalls();
  env["PI_TEST_TAG_OUTPUT"] = "";
  assert.deepEqual(
    await resolveOfficialHost(tokenlessVersion, {
      cachePath,
      cacheSha256: tokenless.cacheSha256,
      tokenless: true,
    }),
    hosted,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

await test("tokenless installer rejects ambiguous checksums, invalid tag SHAs, and mismatched bytes", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-provenance-"));
  const plainRef = `${tagSha}\t${tagRef}\n`;
  const env = mockOfficialGit(t, root.path, plainRef);
  const cachePath = join(root.path, "installer.json");
  const fixture = officialHost(tokenlessVersion);
  const sums = string(await fixture(releaseSumsUrl)?.text());
  const [firstLine] = sums.split("\n");
  const cases = [
    { tag: "", error: /Official release tag must identify a source commit/ },
    { tag: `bad\t${tagRef}\n`, error: /Official release tag must identify a source commit/ },
    {
      tag: `${plainRef}bad\t${tagRef}^{}\n`,
      error: /Official release tag must identify a source commit/,
    },
    {
      sums: `${sums}\n${string(firstLine)}\n`,
      error: /Duplicate official SHA256SUMS filename/,
    },
    {
      sums: `${sums}\nabcdef  pi-release.tar.gz\n`,
      error: /Invalid official SHA256SUMS digest: pi-release\.tar\.gz/,
    },
    { fault: "sums mismatch", error: /Changed official installer asset/ },
    { fault: "source origin", error: /differs from its release's source lock/ },
  ];
  for (const check of cases) {
    env["PI_TEST_TAG_OUTPUT"] = check.tag ?? plainRef;
    const respond =
      check.fault === undefined ? fixture : officialHost(tokenlessVersion, check.fault);
    const fetch = t.mock.method(globalThis, "fetch", (/** @type {string} */ url) =>
      url === releaseSumsUrl && check.sums !== undefined ? new Response(check.sums) : respond(url),
    );
    try {
      await assert.rejects(
        resolveOfficialHost(tokenlessVersion, { cachePath, tokenless: true }),
        check.error,
      );
      assert.ok(!existsSync(cachePath));
    } finally {
      fetch.mock.restore();
    }
  }
});

await test("abort stops the tokenless tag lookup before requesting release assets", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-abort-"));
  const env = mockOfficialGit(t, root.path, "");
  const marker = "git-started";
  env["PI_TEST_GIT_STARTED"] = join(root.path, marker);
  const cachePath = join(root.path, "installer.json");
  const fetch = t.mock.method(globalThis, "fetch", officialHost(tokenlessVersion));
  const controller = new AbortController();
  const reason = new Error("Aborted while looking up the official tag");
  const events = watch(root.path, { signal: AbortSignal.timeout(5_000) });
  const aborted = assert.rejects(
    resolveOfficialHost(tokenlessVersion, {
      cachePath,
      signal: controller.signal,
      tokenless: true,
    }),
    (error) => error === reason,
  );
  for await (const event of events) {
    if (event.filename === marker) {
      break;
    }
  }
  controller.abort(reason);
  await aborted;
  assert.ok(!fetch.mock.calls.some(({ arguments: [url] }) => url === releaseSumsUrl));
  assert.ok(!existsSync(cachePath));
});

await test("tokenless tag lookup retries only transient Git failures and reports normalized stderr", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-retry-"));
  const env = mockOfficialGit(t, root.path, `${tagSha}\t${tagRef}\n`);
  const attempts = join(root.path, "attempts");
  env["PI_TEST_GIT_ATTEMPTS"] = attempts;
  env["PI_TEST_GIT_STDERR"] =
    "  fatal: unable to access upstream\r\n  The requested URL returned error: 503\n";
  env["PI_TEST_GIT_FAILURES"] = "2";
  /** @type {number[]} */
  const delays = [];
  t.mock.method(timers, "setTimeout", async (/** @type {number} */ delay) => {
    delays.push(delay);
  });
  const fetch = t.mock.method(globalThis, "fetch", officialHost(tokenlessVersion));
  writeFileSync(attempts, "0\n");
  const host = await resolveOfficialHost(tokenlessVersion, { tokenless: true });
  assert.equal(host.installer.provenance.sourceRef, tagSha);
  assert.equal(readFileSync(attempts, "utf8"), "3\n");
  assert.deepEqual(delays, [500, 1_000]);

  env["PI_TEST_GIT_STDERR"] =
    "  remote: Repository not found.\r\n  fatal: repository unavailable\n";
  delays.length = 0;
  fetch.mock.resetCalls();
  writeFileSync(attempts, "0\n");
  await assert.rejects(resolveOfficialHost(tokenlessVersion, { tokenless: true }), {
    message:
      "Official release tag lookup failed: v9.8.7 (git ls-remote exited 128): remote: Repository not found. fatal: repository unavailable",
  });
  assert.equal(readFileSync(attempts, "utf8"), "1\n");
  assert.deepEqual(delays, []);
  assert.ok(!fetch.mock.calls.some(({ arguments: [url] }) => url === releaseSumsUrl));
});

await test("tokenless tag lookup stops at the shared wall-clock retry budget", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-tokenless-retry-budget-"));
  const env = mockOfficialGit(t, root.path, `${tagSha}\t${tagRef}\n`);
  const attempts = join(root.path, "attempts");
  env["PI_TEST_GIT_ATTEMPTS"] = attempts;
  env["PI_TEST_GIT_STDERR"] = "fatal: Could not resolve host\n";
  env["PI_TEST_GIT_FAILURES"] = "1";
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.method(timers, "setTimeout", async () => {
    // The elapsed deadline includes both the command and the backoff.
    now = 30_000;
  });
  t.mock.method(globalThis, "fetch", officialHost(tokenlessVersion));
  writeFileSync(attempts, "0\n");
  await assert.rejects(
    resolveOfficialHost(tokenlessVersion, { tokenless: true }),
    /Could not resolve host/,
  );
  assert.equal(readFileSync(attempts, "utf8"), "1\n");
});

await test("host resolution wires transient retries and reports HTTP errors on installer inputs", async (t) => {
  const version = "9.8.7";
  const official = officialHost(version);
  const forkRef = "b".repeat(40);
  const failures = new Map([
    [mainUrl, 502],
    [`${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/latest`, 503],
    [`${NPM_REGISTRY}${encodeURIComponent("@earendil-works/pi-ai")}/${version}`, 504],
    [sourceLock, 503],
  ]);
  const delay = t.mock.method(timers, "setTimeout", async () => undefined);
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    const status = failures.get(url);
    if (status !== undefined) {
      failures.delete(url);
      return new Response(null, { status });
    }
    return url === mainUrl ? Response.json({ sha: forkRef }) : official(url);
  });
  assert.deepEqual(await resolveHostTargets(), { officialVersion: version, forkRef });
  assert.equal(failures.size, 0);
  assert.equal(delay.mock.callCount(), 4);
  fetch.mock.restore();

  let lockAttempts = 0;
  t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) => {
    if (url === sourceLock) {
      lockAttempts++;
      return new Response(null, { status: 404 });
    }
    return official(url);
  });
  await assert.rejects(resolveHostTargets({ host: "official" }), {
    message: `Official installer input: ${sourceLock} (HTTP 404)`,
  });
  assert.equal(lockAttempts, 1);
});

await test("verified official installer cache eliminates redundant fetches and fails closed on tampering", async (t) => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-official-cache-"));
  const version = "9.8.7";
  const cachePath = join(root.path, "official-installer.json");
  const fetch = t.mock.method(globalThis, "fetch", officialHost(version));
  const first = await resolveHostTargets({
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
  });
  assert.equal(first.officialVersion, version);
  assert.match(first.officialInstallerSha256 ?? "", /^[a-f0-9]{64}$/);
  assert.ok(fetch.mock.callCount() > 0);

  fetch.mock.resetCalls();
  const cache = {
    host: "official",
    officialVersion: version,
    officialInstallerCache: cachePath,
    officialInstallerSha256: first.officialInstallerSha256,
  };
  assert.deepEqual(await resolveHostTargets(cache), first);
  assert.equal(fetch.mock.callCount(), 0);

  const forkRef = "b".repeat(40);
  assert.deepEqual(await resolveHostTargets({ ...cache, host: "fork", forkRef }), {
    officialVersion: "",
    forkRef,
  });
  await assert.rejects(
    resolveHostTargets({ ...cache, officialVersion: "9.8.8" }),
    /Cached official installer version mismatch/,
  );

  writeFixtureJson(cachePath, { ...readObject(cachePath), schema: 2 });
  await assert.rejects(
    resolveHostTargets({ ...cache, officialInstallerSha256: sha256(cachePath) }),
    /Unsupported cached official installer schema/,
  );
  writeFileSync(cachePath, '{"tampered":true}\n');
  await assert.rejects(resolveHostTargets(cache), /Cached official installer digest mismatch/);
  rmSync(cachePath);
  await assert.rejects(
    resolveHostTargets({ ...cache, officialInstallerSha256: "not-a-digest" }),
    /Invalid official installer cache digest/,
  );
  assert.equal(fetch.mock.callCount(), 0);

  assert.deepEqual(await resolveHostTargets(cache), first);
  assert.ok(fetch.mock.callCount() > 0);
  assert.equal(sha256(cachePath), first.officialInstallerSha256);
});

await test("officialRelease resolves the recursive cohort once and rejects invalid or incomplete releases", async (t) => {
  const aiName = "@earendil-works/pi-ai";
  const coreName = "@earendil-works/pi-agent-core";
  const agent = {
    ...metadata(codingAgent, { [aiName]: "^0.86.1", chalk: "6.0.0" }),
    gitHead: "c".repeat(40),
  };
  const ai = metadata(aiName, { [coreName]: "^0.86.1" });
  const core = metadata(coreName, { [codingAgent]: "^0.86.1" });
  const responses = new Map([
    [`${NPM_REGISTRY}${encodeURIComponent(codingAgent)}/latest`, agent],
    [`${NPM_REGISTRY}${encodeURIComponent(aiName)}/0.86.1`, ai],
    [`${NPM_REGISTRY}${encodeURIComponent(coreName)}/0.86.1`, core],
  ]);
  /** @type {string[]} */
  const requests = [];
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string | URL} */ url) => {
    const key = String(url);
    requests.push(key);
    assert.ok(responses.has(key), `Unexpected metadata request: ${key}`);
    return Response.json(responses.get(key));
  });
  assert.deepEqual(await officialRelease(), {
    version: agent.version,
    integrity: agent.dist.integrity,
    tarball: agent.dist.tarball,
    gitHead: agent.gitHead,
    cohort: { [codingAgent]: agent.version, [aiName]: ai.version, [coreName]: core.version },
    packages: { [codingAgent]: agent, [aiName]: ai, [coreName]: core },
  });
  assert.deepEqual(requests, [...responses.keys()]);
  fetch.mock.restore();

  const noFetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("must not fetch");
  });
  await assert.rejects(officialRelease("0.87.0-beta.1"), /exact stable/);
  await assert.rejects(officialRelease("00.86.1"), /exact stable/);
  assert.equal(noFetch.mock.callCount(), 0);
  noFetch.mock.restore();

  const aiUrl = `${NPM_REGISTRY}${encodeURIComponent(aiName)}/0.86.1`;
  const member = metadata(aiName);
  /** @param {Response} reply */
  const onAi = (reply) => (/** @type {string} */ url) =>
    url === aiUrl ? reply : Response.json(agent);
  /** @type {[string | undefined, (url: string) => Response, RegExp | ((error: unknown) => boolean)][]} */
  const rejections = [
    [
      "0.86.1",
      () => Response.json({ ...metadata(codingAgent), version: "0.86.2" }),
      /Unexpected official release: .*@0\.86\.1 returned 0\.86\.2/,
    ],
    ["0.86.1", () => new Response(null, { status: 404 }), /pi-coding-agent@0\.86\.1: HTTP 404/],
    [
      undefined,
      onAi(new Response("missing", { status: 404 })),
      /cohort is not fully published: @earendil-works\/pi-ai/,
    ],
    [
      undefined,
      onAi(Response.json({ ...member, name: "@earendil-works/unexpected" })),
      /Unexpected cohort package: .*pi-ai/,
    ],
    [
      undefined,
      onAi(Response.json({ ...member, version: "0.86.2" })),
      /Unexpected cohort release: .*pi-ai/,
    ],
    [
      undefined,
      onAi(Response.json({ ...member, dependencies: [] })),
      /Invalid cohort dependencies: .*pi-ai/,
    ],
    [
      undefined,
      onAi(Response.json({ ...member, dist: { ...member.dist, tarball: "" } })),
      /Missing cohort integrity or tarball: .*pi-ai/,
    ],
    [
      undefined,
      onAi(Response.json({ ...member, dist: { ...member.dist, integrity: null } })),
      /Missing cohort integrity or tarball: .*pi-ai/,
    ],
    [
      undefined,
      onAi(new Response("{")),
      (error) => error instanceof SyntaxError && error.message.includes(aiUrl),
    ],
  ];
  for (const [requested, respond, expected] of rejections) {
    const mockFetch = t.mock.method(globalThis, "fetch", async (/** @type {string} */ url) =>
      respond(url),
    );
    try {
      await assert.rejects(officialRelease(requested), expected);
    } finally {
      mockFetch.mock.restore();
    }
  }
});

await test("official installer follows chained annotated tags and fails closed on provenance faults", async (t) => {
  const chained = t.mock.method(globalThis, "fetch", officialHost("9.8.7", "chained tags"));
  assert.deepEqual(await resolveHostTargets({ host: "official" }), {
    officialVersion: "9.8.7",
    forkRef: "",
  });
  assert.deepEqual(
    chained.mock.calls
      .map((call) => string(call.arguments[0]))
      .filter((url) => url.includes("/git/tags/")),
    ["b", "c"].map(
      (tag) => `https://api.github.com/repos/earendil-works/pi/git/tags/${tag.repeat(40)}`,
    ),
  );
  assert.ok(chained.mock.calls.some((call) => call.arguments[0] === sourceLock));
  chained.mock.restore();

  const faults = {
    "missing asset": /Missing\/ambiguous official installer asset/,
    "duplicate asset": /Missing\/ambiguous official installer asset/,
    "asset URL": /installer asset URL mismatch: pi-coding-agent-install-package-lock\.json/,
    "asset digest": /Changed official installer asset/,
    "malformed asset digest": /Invalid official installer asset digest/,
    "source origin": /differs from its release's source lock: package\.json at a{40}/,
    "sums mismatch": /Official SHA256SUMS mismatch/,
    "cohort version": /Official lock version mismatch/,
    "cohort declarations": /Official lock declaration mismatch/,
    "malformed tag SHA": /Official release tag must identify a source commit/,
    "tag cycle": /annotated tag cycle/,
    draft: /Official release is a draft/,
    prerelease: /Official release is a prerelease/,
  };
  const version = "0.86.1";
  for (const [fault, expected] of Object.entries(faults)) {
    const fetch = t.mock.method(globalThis, "fetch", officialHost(version, fault));
    try {
      await assert.rejects(
        resolveHostTargets({ officialVersion: version, forkRef: "b".repeat(40) }),
        expected,
      );
      const requests = fetch.mock.calls.map((call) => string(call.arguments[0]));
      if (fault === "malformed tag SHA") {
        assert.ok(!requests.some((url) => url.includes("/git/tags/")));
      }
      if (fault === "malformed asset digest" || fault === "asset URL") {
        assert.ok(
          !requests.some((url) => url.endsWith("/pi-coding-agent-install-package-lock.json")),
        );
      }
    } finally {
      fetch.mock.restore();
    }
  }

  using root = mkdtempDisposableSync(join(tmpdir(), "pi-official-origin-"));
  const host = join(root.path, "host");
  const fetch = t.mock.method(globalThis, "fetch", officialHost(version, "source origin"));
  try {
    await assert.rejects(
      prepareHost(host, "official", version, isolatedEnvironment(root.path), {}),
      faults["source origin"],
    );
    assert.equal(existsSync(host), false);
    mkdirSync(host);
    await assert.rejects(
      prepareHost(host, "official", version, isolatedEnvironment(root.path), {}),
      faults["source origin"],
    );
    assert.equal(existsSync(join(host, "package.json")), false);
    assert.equal(existsSync(join(host, "package-lock.json")), false);
  } finally {
    fetch.mock.restore();
  }
});

await test("fork receipts verify the clean native artifact, installer inputs, and both archive digests", () => {
  const ref = "a".repeat(40);
  const bytes = Buffer.alloc(64 * 1024 + 3, "a");
  const file = "tarballs/coding-agent.tgz";
  const pkg = {
    name: codingAgent,
    version: "0.86.1",
    file,
    sha256: sha256Hex(bytes),
    integrity: sha512Sri(bytes),
  };
  const art = { name: pkg.name, version: pkg.version, tarball: file, integrity: pkg.integrity };
  /** @type {{ label: string, message?: RegExp, dirty?: boolean, packages?: object[], artifacts?: object[], omitInstall?: boolean, tamperInstall?: boolean }[]} */
  const cases = [
    { label: "valid" },
    {
      label: "duplicate package",
      packages: [pkg, pkg],
      artifacts: [art, art],
      message: /Duplicate fork artifact package: .*pi-coding-agent/,
    },
    {
      label: "archive path escape",
      packages: [{ ...pkg, file: "tarballs/../coding-agent.tgz" }],
      message: /Fork archive must stay in its artifact directory/,
    },
    {
      label: "archive SHA-256",
      packages: [{ ...pkg, sha256: "0".repeat(64) }],
      message: /Changed fork artifact: .*pi-coding-agent/,
    },
    {
      label: "archive SHA-512",
      packages: [{ ...pkg, integrity: "sha512-wrong" }],
      artifacts: [{ ...art, integrity: "sha512-wrong" }],
      message: /Changed fork artifact integrity: .*pi-coding-agent/,
    },
    {
      label: "missing installer input",
      omitInstall: true,
      message: /Fork artifact must carry source and consumer installer inputs/,
    },
    {
      label: "changed installer input",
      tamperInstall: true,
      message: /Changed fork install input: package\.json/,
    },
    {
      label: "dirty source",
      dirty: true,
      message: /Fork artifacts do not identify the exact clean source/,
    },
    {
      label: "package count",
      artifacts: [art, { ...art, name: "@earendil-works/pi-ai" }],
      message: /Fork package count differs from manifest/,
    },
  ];
  for (const {
    label,
    message,
    dirty = false,
    packages = [pkg],
    artifacts = [art],
    omitInstall,
    tamperInstall,
  } of cases) {
    using root = mkdtempDisposableSync(join(tmpdir(), "pi-fork-artifact-"));
    mkdirSync(join(root.path, "tarballs"));
    writeFileSync(join(root.path, file), bytes);
    mkdirSync(join(root.path, "install-lock"));
    const installFiles = Object.fromEntries(
      FORK_INSTALL_FILES.filter((input) => !(omitInstall === true && input === "package.json")).map(
        (input) => {
          const path = join(root.path, input);
          writeFixtureJson(path, {});
          return [input, sha256(path)];
        },
      ),
    );
    if (tamperInstall === true) {
      writeFixtureJson(join(root.path, "package.json"), { unexpected: true });
    }
    const manifest = join(root.path, "manifest.json");
    writeFixtureJson(manifest, { source: { commit: ref, dirty }, packages: artifacts });
    const receipt = { ref, artifactManifestSha256: sha256(manifest), installFiles, packages };
    writeFixtureJson(join(root.path, "receipt.json"), receipt);
    if (message === undefined) {
      assert.deepEqual(verifyForkArtifact(root.path), receipt, label);
    } else {
      assert.throws(() => verifyForkArtifact(root.path), message, label);
    }
  }
});

await test("resolve-hosts CLI documents outputs, writes pinned fork identities offline, and rejects unknown flags", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-resolve-hosts-cli-"));
  const output = join(root.path, "output");
  const cachePath = join(root.path, "installer.json");
  /** @param {...string} args */
  const invoke = (...args) =>
    spawnSync(process.execPath, ["scripts/resolve-hosts.mjs", ...args], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output, PI_OFFICIAL_INSTALLER_CACHE: cachePath },
    });
  const help = invoke("--help");
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /official-installer-sha256/);
  const invalid = invoke("--unknown");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /Unknown option '--unknown'/);
  assert.equal(existsSync(output), false);
  const ref = "b".repeat(40);
  const resolved = invoke("--host", "fork", "--fork-ref", ref);
  assert.equal(resolved.status, 0, resolved.stderr);
  assert.deepEqual(JSON.parse(resolved.stdout), { officialVersion: "", forkRef: ref });
  assert.equal(
    readFileSync(output, "utf8"),
    `official-version=\nfork-ref=${ref}\nofficial-installer-sha256=\n`,
  );
  assert.equal(existsSync(cachePath), false);
});
