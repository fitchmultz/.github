import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import timers from "node:timers/promises";
import { codingAgent, readRecord, records, string } from "../scripts/common.mjs";
import { officialHost } from "./fixtures/official-host.mjs";

const sourceSha = "a".repeat(40);
const forkSha = "b".repeat(40);
const mainSha = "c".repeat(40);
const mainUrl = "https://api.github.com/repos/fitchmultz/pi/commits/main";

/** @param {NodeJS.ProcessEnv} environment */
function applyEnvironment(environment) {
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
// Execute the actual script, including environment parsing and GITHUB_OUTPUT writes.
// Only external HTTP is replaced; no matrix-selection logic is reimplemented here.
/** @param {import("node:test").TestContext} t @param {NodeJS.ProcessEnv} [environment] @param {{official?:boolean,fault?:string,main?:object,mainStatus?:number,manifests?:Record<string,object>}} [options] */
async function resolveFixture(
  t,
  environment = {},
  { official = true, fault, main = { sha: mainSha }, mainStatus = 200, manifests = {} } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "pi-resolve-"));
  const output = join(root, "output");
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    REPOSITORY: "all",
    ALLOW_UNLISTED: undefined,
    DOCS_ONLY: undefined,
    HOST: undefined,
    SOURCE_REF: undefined,
    OFFICIAL_VERSION: undefined,
    FORK_REF: undefined,
    PI_OFFICIAL_INSTALLER_CACHE: undefined,
    PI_OFFICIAL_INSTALLER_SHA256: undefined,
    GH_TOKEN: undefined,
    ...environment,
    GITHUB_OUTPUT: output,
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  /** @type {string[]} */
  const requests = [];
  const version =
    env.OFFICIAL_VERSION === "latest" || env.OFFICIAL_VERSION === ""
      ? undefined
      : env.OFFICIAL_VERSION;
  const publication = official ? officialHost(version, fault) : undefined;
  const fetch = t.mock.method(globalThis, "fetch", async (/** @type {string | URL} */ url) => {
    requests.push(String(url));
    const response = publication?.(String(url));
    if (response) {
      return response;
    }
    const { hostname, pathname } = new URL(url);
    assert.equal(hostname, "api.github.com");
    if (String(url) === mainUrl) {
      return Response.json(main, { status: mainStatus });
    }
    const match = pathname.match(
      /^\/repos\/fitchmultz\/([^/]+)\/(commits\/[^/]+|contents\/package\.json)$/,
    );
    assert.ok(
      match?.[1] !== undefined && match[2] !== undefined,
      `Unexpected GitHub request: ${String(url)}`,
    );
    const manifest = manifests[match[1]];
    assert.ok(
      fleet.some((entry) => entry.repo === match[1]) || manifest,
      `Unexpected GitHub request: ${String(url)}`,
    );
    if (match[2].startsWith("commits/")) {
      return Response.json({ sha: sourceSha, commit: { tree: { sha: "d".repeat(40) } } });
    }
    assert.equal(new URL(url).searchParams.get("ref"), sourceSha);
    if (manifest) {
      return Response.json({ content: Buffer.from(JSON.stringify(manifest)).toString("base64") });
    }
    return Response.json({
      content: Buffer.from(
        JSON.stringify({ devDependencies: { [codingAgent]: "0.1.0" } }),
      ).toString("base64"),
    });
  });
  const log = t.mock.method(console, "log", () => {
    /* Capture CLI output through GITHUB_OUTPUT. */
  });
  try {
    applyEnvironment(env);
    let error;
    try {
      await import(`../scripts/resolve-matrix.mjs?fixture=${encodeURIComponent(root)}`);
    } catch (caught) {
      assert.ok(caught instanceof Error);
      error = caught;
    }
    /** @type {Record<string,string>} */
    const outputs = Object.fromEntries(
      (existsSync(output) ? readFileSync(output, "utf8").trim().split("\n") : []).map((line) => [
        line.slice(0, line.indexOf("=")),
        line.slice(line.indexOf("=") + 1),
      ]),
    );
    return {
      error,
      requests,
      outputs,
      lanes:
        outputs.matrix !== undefined ? records(readRecord(JSON.parse(outputs.matrix)).include) : [],
    };
  } finally {
    fetch.mock.restore();
    log.mock.restore();
    applyEnvironment(previous);
    rmSync(root, { recursive: true, force: true });
  }
}

/** @param {Awaited<ReturnType<typeof resolveFixture>>} result */
function passed(result) {
  assert.ifError(result.error);
  assert.ok(result.lanes.length > 0);
  assert.ok(result.lanes.every((lane) => lane.ref === sourceSha));
}

/** @param {Record<string,unknown>[]} lanes @param {string} repo */
const platformLabels = (lanes, repo) =>
  lanes
    .filter((lane) => lane.repo === repo)
    .map((lane) => `${string(lane.os)}/${string(lane.node)}`);

await test("npm latest without a published GitHub release emits no matrix or fork build outputs", async (t) => {
  const result = await resolveFixture(t, { OFFICIAL_VERSION: "" }, { fault: "missing release" });
  assert.match(result.error?.message ?? "", /releases\/tags\/v9\.8\.7 \(HTTP 404\)/);
  assert.deepEqual(result.outputs, {});
});

await test("default and explicit both preserve all fleet repositories and required Node/platform lanes", async (t) => {
  const result = await resolveFixture(t);
  const explicit = await resolveFixture(t, { HOST: "both", OFFICIAL_VERSION: "latest" });
  passed(result);
  passed(explicit);
  assert.deepEqual(result.outputs, explicit.outputs);
  for (const run of [result, explicit]) {
    assert.equal(run.requests.filter((url) => url === mainUrl).length, 1);
  }
  assert.equal(result.outputs.forkRef, mainSha);
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"]))), {
    include: [],
  });
  assert.ok(result.lanes.every((lane) => lane.hasStatic === false));
  assert.equal(result.lanes.length, 28);
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane.repo))],
    fleet.map((entry) => entry.repo),
  );
  for (const entry of fleet) {
    const lanes = result.lanes.filter((lane) => lane.repo === entry.repo);
    assert.deepEqual([...new Set(lanes.map((lane) => lane.host))], ["official", "fork"]);
  }
  assert.ok(
    result.lanes
      .filter((lane) => lane.host === "official")
      .every((lane) => lane.version === "9.8.7" && lane.label === "official"),
  );
  const official = result.lanes.filter((lane) => lane.host === "official");
  const fork = result.lanes.filter((lane) => lane.host === "fork");
  assert.deepEqual(platformLabels(official, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-fitch-kit"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-mcp-adapter"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-codex-goal"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-cursor-sdk"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-agent-browser-native"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-posthorse"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-subagents"), ["ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-apply-edits"), ["ubuntu-latest/26", "macos-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-oracle"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "pi-zai-mcp"), ["ubuntu-latest/26"]);
  assert.deepEqual(platformLabels(fork, "macuse"), ["macos-latest/26"]);
  assert.ok(
    result.requests
      .filter((url) => url.includes("/commits/"))
      .every((url) => url.endsWith("/commits/main")),
  );
  assert.equal(
    result.requests.filter((url) => url.startsWith("https://registry.npmjs.org/")).length,
    2,
    "Resolve the cohort once across the fleet",
  );
  assert.equal(result.requests.filter((url) => url.endsWith("/SHA256SUMS")).length, 1);
});

await test("fork reverse dependencies preserve all 14 required fork lanes without any official npm or CLI lookup", async (t) => {
  const both = await resolveFixture(t);
  const fork = await resolveFixture(
    t,
    {
      HOST: "fork",
      FORK_REF: forkSha,
      SOURCE_REF: "compatibility/pi-releases",
      OFFICIAL_VERSION: "latest",
    },
    { official: false },
  );
  passed(both);
  passed(fork);
  assert.deepEqual(
    fork.lanes,
    both.lanes.filter((lane) => lane.host === "fork"),
  );
  assert.equal(fork.outputs.forkRef, forkSha);
  assert.equal(fork.lanes.length, 14);
  assert.equal(new Set(fork.lanes.map((lane) => lane.repo)).size, 12);
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-posthorse"));
  assert.ok(fork.lanes.some((lane) => lane.repo === "pi-agent-skills"));
  assert.ok(
    fork.lanes.every(
      (lane) => lane.host === "fork" && lane.label === "fork" && lane.version === "",
    ),
  );
  assert.equal(
    fork.requests.filter((url) => url.endsWith("/commits/compatibility%2Fpi-releases")).length,
    12,
  );
  assert.equal(
    fork.requests.filter((url) => url.endsWith(`/contents/package.json?ref=${sourceSha}`)).length,
    12,
  );
});

await test("an individual PR qualifies latest rather than selecting its stale locked development version", async (t) => {
  const result = await resolveFixture(t, {
    REPOSITORY: "fitchmultz/pi-fitch-kit",
    SOURCE_REF: sourceSha,
  });
  passed(result);
  assert.deepEqual(
    result.lanes.map(({ host, label, version, node }) => ({ host, label, version, node })),
    [
      { host: "official", label: "official", version: "9.8.7", node: "26" },
      { host: "fork", label: "fork", version: "", node: "26" },
    ],
  );
  assert.equal(result.outputs.testedTree, "d".repeat(40));
  assert.ok(
    result.requests.includes(
      `https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/${sourceSha}`,
    ),
  );
  assert.equal(result.requests.filter((url) => url.endsWith("/latest")).length, 1);
});

await test("resolved identities stay frozen across later jobs instead of resolving a newer host mid-run", async (t) => {
  const result = await resolveFixture(t, {
    OFFICIAL_VERSION: "9.8.6",
    FORK_REF: forkSha,
    SOURCE_REF: "main",
  });
  passed(result);
  assert.equal(result.lanes.length, 28);
  assert.equal(new Set(result.lanes.map((lane) => lane.repo)).size, 12);
  assert.ok(
    result.lanes
      .filter((lane) => lane.host === "official")
      .every((lane) => lane.version === "9.8.6"),
  );
  assert.equal(result.outputs.forkRef, forkSha);
  assert.equal(
    result.requests.filter((url) => url.endsWith("/latest") || url === mainUrl).length,
    0,
  );
});

await test("an individual fork selection resolves maintained main without official lookups", async (t) => {
  const result = await resolveFixture(
    t,
    { HOST: "fork", REPOSITORY: "fitchmultz/pi-fitch-kit" },
    { official: false },
  );
  passed(result);
  assert.equal(result.outputs.forkRef, mainSha);
  assert.equal(result.lanes.length, 1);
  assert.ok(result.lanes.every((lane) => lane.host === "fork"));
  assert.deepEqual(result.requests, [
    mainUrl,
    "https://api.github.com/repos/fitchmultz/pi-fitch-kit/commits/main",
    `https://api.github.com/repos/fitchmultz/pi-fitch-kit/contents/package.json?ref=${sourceSha}`,
  ]);
});

await test("static gates run once per frozen source only for complete split contracts", async (t) => {
  const scripts = { "check:static": "lint", "check:runtime": "test" };
  const result = await resolveFixture(
    t,
    {
      REPOSITORY:
        "fitchmultz/pi-subagents,fitchmultz/macuse,fitchmultz/pi-subagents,fitchmultz/pi-fitch-kit",
    },
    {
      manifests: {
        "pi-subagents": { scripts },
        macuse: { scripts },
        "pi-fitch-kit": { scripts: { "check:runtime": "test" } },
      },
    },
  );
  passed(result);
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"]))).include, [
    {
      repo: "pi-subagents",
      repository: "fitchmultz/pi-subagents",
      ref: sourceSha,
      os: "ubuntu-latest",
    },
    { repo: "macuse", repository: "fitchmultz/macuse", ref: sourceSha, os: "ubuntu-latest" },
  ]);
  assert.deepEqual(platformLabels(result.lanes, "macuse"), ["macos-latest/26", "macos-latest/26"]);
  assert.equal(result.lanes.filter((lane) => lane.hasStatic === true).length, 6);
  assert.ok(result.lanes.every((lane) => lane.hasStatic === (lane.repo !== "pi-fitch-kit")));
});

await test("docs-only resolves just the static job at the selected commit without fetching either host", async (t) => {
  const env = { DOCS_ONLY: "true", REPOSITORY: "fitchmultz/macuse", SOURCE_REF: sourceSha };
  const scripts = { "check:static": "lint", "check:runtime": "test" };
  const result = await resolveFixture(t, env, { manifests: { macuse: { scripts } } });
  assert.ifError(result.error);
  assert.deepEqual(result.requests, [
    `https://api.github.com/repos/fitchmultz/macuse/commits/${sourceSha}`,
    `https://api.github.com/repos/fitchmultz/macuse/contents/package.json?ref=${sourceSha}`,
  ]);
  assert.deepEqual(result.outputs.matrix, '{"include":[]}');
  assert.deepEqual(readRecord(JSON.parse(string(result.outputs["static-matrix"]))).include, [
    { repo: "macuse", repository: env.REPOSITORY, ref: sourceSha, os: "ubuntu-latest" },
  ]);

  const missing = await resolveFixture(t, env);
  assert.match(missing.error?.message ?? "", /macuse.*check:static/);
  assert.deepEqual(missing.outputs, {});
});

await test("official-only selection preserves every official lane without resolving the fork", async (t) => {
  const both = await resolveFixture(t, { HOST: "both" });
  const official = await resolveFixture(t, { HOST: "official" });
  passed(both);
  passed(official);
  assert.deepEqual(
    official.lanes,
    both.lanes.filter((lane) => lane.host === "official"),
  );
  assert.equal(official.lanes.length, 14);
  assert.equal(official.outputs.forkRef, "");
  assert.equal(official.requests.includes(mainUrl), false);
});

await test("invalid host selectors fail closed before fetching or emitting outputs", async (t) => {
  for (const HOST of ["", "Official", "none", "Fork", "fork ", "all"]) {
    const result = await resolveFixture(t, { HOST });
    assert.match(result.error?.message ?? "", /Host must be both, official or fork/);
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

await test("failed or invalid maintained-main resolution emits no qualification outputs", async (t) => {
  t.mock.method(timers, "setTimeout", async () => undefined);
  for (const options of [{ mainStatus: 503 }, { main: { sha: "main" } }, { main: {} }]) {
    const result = await resolveFixture(t, { HOST: "fork" }, { official: false, ...options });
    assert.match(
      result.error?.message ?? "",
      /HTTP 503|Fork host must be pinned to a full commit SHA/,
    );
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(
      result.requests,
      options.mainStatus === 503 ? [mainUrl, mainUrl, mainUrl, mainUrl, mainUrl] : [mainUrl],
    );
  }
});

await test("unknown repositories and nonimmutable fork targets still fail closed", async (t) => {
  for (const environment of [
    { HOST: "fork", REPOSITORY: "fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/unknown" },
    { HOST: "both", REPOSITORY: "fitchmultz/pi-fitch-kit," },
    { HOST: "fork", FORK_REF: "main" },
  ]) {
    const result = await resolveFixture(t, environment);
    assert.match(
      result.error?.message ?? "",
      /No applicable fleet repository|Fork host must be pinned to a full commit SHA/,
    );
    assert.deepEqual(result.outputs, {});
    assert.deepEqual(result.requests, []);
  }
});

await test("comma-separated repository selection resolves only the listed repositories in order", async (t) => {
  const result = await resolveFixture(t, {
    REPOSITORY: "fitchmultz/pi-fitch-kit,fitchmultz/pi-zai-mcp",
  });
  passed(result);
  assert.deepEqual(
    [...new Set(result.lanes.map((lane) => lane.repo))],
    ["pi-fitch-kit", "pi-zai-mcp"],
  );
  assert.equal(result.lanes.length, 4);
});

await test("unlisted caller repositories derive lanes from their own package.json when ALLOW_UNLISTED=true", async (t) => {
  const linux = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-followups", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    {
      manifests: {
        "pi-followups": {
          name: "@fitchmultz/pi-followups",
          private: true,
          pi: { extensions: ["./extensions/followups.ts"] },
        },
      },
    },
  );
  passed(linux);
  assert.deepEqual(
    linux.lanes.map(({ repo, os, node, host }) => ({ repo, os, node, host })),
    [
      { repo: "pi-followups", os: "ubuntu-latest", node: "26", host: "official" },
      { repo: "pi-followups", os: "ubuntu-latest", node: "26", host: "fork" },
    ],
  );

  const mac = await resolveFixture(
    t,
    { REPOSITORY: "fitchmultz/pi-mac-only", ALLOW_UNLISTED: "true", SOURCE_REF: sourceSha },
    {
      manifests: {
        "pi-mac-only": {
          name: "@fitchmultz/pi-mac-only",
          private: true,
          os: ["darwin"],
          scripts: { "check:static": "lint", "check:runtime": "test" },
          pi: { extensions: ["./index.ts"] },
        },
      },
    },
  );
  passed(mac);
  assert.deepEqual(readRecord(JSON.parse(string(mac.outputs["static-matrix"]))).include, [
    {
      repo: "pi-mac-only",
      repository: "fitchmultz/pi-mac-only",
      ref: sourceSha,
      os: "macos-latest",
    },
  ]);
  assert.deepEqual(
    mac.lanes.map(({ os, node, host }) => ({ os, node, host })),
    [
      { os: "macos-latest", node: "26", host: "official" },
      { os: "macos-latest", node: "26", host: "fork" },
    ],
  );
});
