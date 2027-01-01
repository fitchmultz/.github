import assert from "node:assert/strict";
import { chmodSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import test from "node:test";
import { inspect } from "node:util";
import { entryFromManifest, fleetLanes, runnerPlatform } from "../scripts/fleet.mjs";
import {
  appendGitHubOutput,
  appendStepSummary,
  githubHeaders,
  parseJsonResponse,
} from "../scripts/github-actions.mjs";
import { normalizeRepoUrl, publishedMetadata } from "../scripts/npm-registry.mjs";
import {
  compareCodeUnits,
  FULL_SHA_PATTERN,
  isOutsideDirectory,
  isPositiveSafeInteger,
  isRecord,
  readMatch,
  REPO_SLUG_PATTERN,
  RUN_ID_PATTERN,
  SHA256_PATTERN,
} from "../scripts/validation.mjs";

/** @param {import("node:test").TestContext} t */
function captureOutput(t) {
  let stdout = "";
  let stderr = "";
  t.mock.method(console, "log", () => undefined);
  t.mock.method(process.stdout, "write", (/** @type {string | Uint8Array} */ chunk) => {
    stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  t.mock.method(process.stderr, "write", (/** @type {string | Uint8Array} */ chunk) => {
    stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  });
  return {
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

await test("runnerPlatform maps Linux and macOS lanes and rejects unsupported platforms", () => {
  assert.equal(runnerPlatform("ubuntu-latest"), "linux");
  assert.equal(runnerPlatform("macos-latest"), "darwin");
  assert.equal(runnerPlatform("xcode-27"), "darwin");
  assert.throws(() => runnerPlatform("windows-latest"), {
    message: "Unsupported runner OS: windows-latest",
  });
});

await test("fleetLanes resolves defaults, host filters, extra platforms, deduplication, and empty nodes", () => {
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }), [
    { os: "ubuntu-latest", node: "26", host: "official", label: "official" },
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(fleetLanes({ repo: "ordinary", kind: "extension" }, "fork"), [
    { os: "ubuntu-latest", node: "26", host: "fork", label: "fork" },
  ]);
  assert.deepEqual(
    fleetLanes({
      repo: "complex",
      kind: "extension",
      nodes: ["27"],
      extraPlatforms: ["macos-latest"],
    }),
    [
      { os: "ubuntu-latest", node: "27", host: "official", label: "official" },
      { os: "ubuntu-latest", node: "27", host: "fork", label: "fork" },
      { os: "macos-latest", node: "26", host: "official", label: "official" },
      { os: "macos-latest", node: "26", host: "fork", label: "fork" },
    ],
  );
  assert.deepEqual(
    fleetLanes(
      {
        repo: "duplicates",
        nodes: ["26", "26"],
        extraPlatforms: ["ubuntu-latest", "macos-latest", "macos-latest"],
      },
      "official",
    ),
    [
      { os: "ubuntu-latest", node: "26", host: "official", label: "official" },
      { os: "macos-latest", node: "26", host: "official", label: "official" },
    ],
  );
  assert.throws(() => fleetLanes({ repo: "empty", nodes: [] }), /empty: nodes is empty/);
});

await test("entryFromManifest derives extension, asset, and macOS-only entries", () => {
  for (const [repo, manifest, expected] of /** @type {const} */ ([
    [
      "ext",
      { pi: { extensions: ["./index.ts"], skills: ["./skills"] } },
      { repo: "ext", kind: "extension" },
    ],
    ["skills", { pi: { skills: ["./skills"] } }, { repo: "skills", kind: "assets" }],
    [
      "mac",
      { os: ["darwin"], pi: { extensions: ["./index.ts"] } },
      { repo: "mac", kind: "extension", os: "macos-latest" },
    ],
    ["mixed", { os: ["linux", "darwin"] }, { repo: "mixed", kind: "assets" }],
  ])) {
    assert.deepEqual(entryFromManifest(repo, manifest), expected);
  }
});

await test("isRecord, readMatch, and isPositiveSafeInteger validate value shapes and bounds", async () => {
  for (const value of [{}, Object.create(null), await import("../scripts/validation.mjs")]) {
    assert.equal(isRecord(value), true);
  }
  for (const value of [null, [], new Date(), new Uint8Array()]) {
    assert.equal(isRecord(value), false);
  }

  assert.equal(readMatch("abc-12", /^[a-z]+-\d+$/), "abc-12");
  assert.throws(() => readMatch(12, /^\d+$/, "expected text"), { message: "expected text" });
  assert.throws(() => readMatch("x", /^\d+$/, "expected digits"), { message: "expected digits" });

  for (const value of [1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(isPositiveSafeInteger(value), true);
  }
  for (const value of [0, -1, "1", 1.5, Infinity, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(isPositiveSafeInteger(value), false);
  }
});

await test("shared input patterns enforce exact SHA, run ID, and repo slug formats", () => {
  for (const [pattern, accepted, rejected] of /** @type {const} */ ([
    [FULL_SHA_PATTERN, "a".repeat(40), ["a".repeat(39), "A".repeat(40), "a".repeat(41)]],
    [SHA256_PATTERN, "b".repeat(64), ["b".repeat(63), "B".repeat(64), "b".repeat(65)]],
    [RUN_ID_PATTERN, "123", ["0", "01", "1e3", "123\n"]],
    [REPO_SLUG_PATTERN, ".one-2_three", ["", ".", "..", "../repo", "owner/repo"]],
  ])) {
    assert.match(accepted, pattern);
    for (const value of rejected) {
      assert.doesNotMatch(value, pattern);
    }
  }
});

await test("compareCodeUnits and isOutsideDirectory enforce deterministic order and path containment", () => {
  assert.deepEqual(["\ue000", "ä", "a", "😀", "Z"].sort(compareCodeUnits), [
    "Z",
    "a",
    "ä",
    "😀",
    "\ue000",
  ]);
  assert.equal(compareCodeUnits("equal", "equal"), 0);

  const base = resolve("repo");
  for (const path of [base, join(base, "child"), join(base, "..notes")]) {
    assert.equal(isOutsideDirectory(base, path), false);
  }
  for (const path of [dirname(base), `${base}-other`]) {
    assert.equal(isOutsideDirectory(base, path), true);
  }
});

await test("githubHeaders validates tokens without echoing malformed secrets", (t) => {
  const env = { ...process.env };
  delete env["GH_TOKEN"];
  t.mock.property(process, "env", env);
  assert.deepEqual(githubHeaders(), { Accept: "application/vnd.github+json" });
  process.env["GH_TOKEN"] = "valid-token";
  assert.equal(githubHeaders()["Authorization"], "Bearer valid-token");
  assert.equal(githubHeaders("explicit-token")["Authorization"], "Bearer explicit-token");
  for (const bad of [
    "",
    " \t ",
    "hidden-secret\r\nX-Custom: injected",
    "hidden-secreté",
    "hidden-secret\u007f",
  ]) {
    assert.throws(() => githubHeaders(bad), { message: "Invalid GH_TOKEN" });
  }
});

await test("appendGitHubOutput and appendStepSummary write lines and reject control characters atomically", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "pi-action-output-"));
  const output = join(root.path, "output");
  const summary = join(root.path, "summary");
  const env = { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary };

  appendGitHubOutput({ skipped: true }, {});
  appendStepSummary("skipped", { GITHUB_STEP_SUMMARY: "" });
  appendGitHubOutput({ result: "a=b", covered: true }, env);
  appendGitHubOutput({ run: 2 }, env);
  for (const key of ["", "invalid=key", "invalid\0key", "invalid\rkey", "invalid\nkey"]) {
    assert.throws(
      () => appendGitHubOutput({ valid: "still not written", [key]: "value" }, env),
      /Invalid GitHub output key/,
    );
  }
  for (const value of ["invalid\0value", "invalid\rvalue", "invalid\nvalue"]) {
    assert.throws(
      () => appendGitHubOutput({ valid: "still not written", invalid: value }, env),
      /Invalid GitHub output value/,
    );
  }
  assert.equal(readFileSync(output, "utf8"), "result=a=b\ncovered=true\nrun=2\n");

  appendStepSummary("# Heading\n- Item", env);
  appendStepSummary("More", env);
  assert.equal(readFileSync(summary, "utf8"), "# Heading\n- Item\nMore\n");
});

await test("parseJsonResponse parses JSON and redacts URL credentials and raw bodies on failure", () => {
  const url = new URL("https://user:password@example.com/packages?token=secret#fragment");
  assert.deepEqual(parseJsonResponse("npm", "GET", url, 200, '{"ok":true}'), { ok: true });
  assert.throws(
    () => parseJsonResponse("npm", "GET", url, 503, "raw-response-secret"),
    (error) => {
      assert.ok(error instanceof Error && error.cause instanceof SyntaxError);
      assert.equal(error.message, "npm GET https://example.com/packages: invalid JSON (HTTP 503)");
      assert.equal(error.cause.message, "Response is not valid JSON");
      assert.equal(error.cause.stack, undefined);
      assert.doesNotMatch(inspect(error), /raw-response-secret|password|token=|fragment/);
      return true;
    },
  );
});

await test("normalizeRepoUrl strips git+ prefixes, .git suffixes, and trailing slashes", () => {
  for (const url of [
    "git+https://example.com/repo.git/",
    "https://example.com/repo.git",
    "https://example.com/repo/",
  ]) {
    assert.equal(normalizeRepoUrl(url), "https://example.com/repo");
  }
});

await test("publishedMetadata normalizes npm view records and forwards diagnostics on failure", async (t) => {
  using bin = mkdtempDisposableSync(join(tmpdir(), "pi-fake-npm-"));
  const npm = join(bin.path, "npm");
  writeFileSync(
    npm,
    [
      "#!/bin/sh",
      'if [ -n "${ARGV_LOG:-}" ]; then printf "%s\\n" "$@" > "$ARGV_LOG"; fi',
      'if [ -n "${FAKE_STDOUT:-}" ]; then printf "%s\\n" "$FAKE_STDOUT"; fi',
      'if [ -n "${FAKE_STDERR:-}" ]; then printf "%s\\n" "$FAKE_STDERR" >&2; fi',
      'if [ -n "${FAKE_SLEEP:-}" ]; then exec sleep "$FAKE_SLEEP"; fi',
      'exit "${FAKE_EXIT:-0}"',
      "",
    ].join("\n"),
  );
  chmodSync(npm, 0o755);

  const entry = {
    repo: "pi-mcp-adapter",
    npmPackage: "@fitchmultz/pi-mcp-adapter",
    npmRelease: "automatic",
  };
  const baseEnv = { ...process.env, PATH: `${bin.path}${delimiter}${process.env["PATH"] ?? ""}` };
  const record = {
    name: "@fitchmultz/pi-mcp-adapter",
    version: "1.2.3",
    repository: { url: "git+https://github.com/fitchmultz/pi-mcp-adapter.git" },
    dist: { integrity: "sha512-fixture" },
  };

  await t.test("accepts single objects and singleton arrays while forwarding npm args", (sub) => {
    sub.mock.method(console, "log", () => undefined);
    // npm 11 emits an object; npm 12.2.0 emits a singleton array.
    for (const metadata of [record, [record]]) {
      const argv = join(bin.path, "argv");
      assert.deepEqual(
        publishedMetadata(entry, ["--registry", "https://registry.example", "--prefer-online"], {
          env: { ...baseEnv, ARGV_LOG: argv, FAKE_STDOUT: JSON.stringify(metadata) },
        }),
        record,
      );
      assert.deepEqual(readFileSync(argv, "utf8").trimEnd().split("\n"), [
        "view",
        "@fitchmultz/pi-mcp-adapter@latest",
        "--json",
        "--registry",
        "https://registry.example",
        "--prefer-online",
      ]);
    }
  });

  await t.test("rejects malformed or mismatched metadata records", (sub) => {
    sub.mock.method(console, "log", () => undefined);
    for (const invalid of [
      null,
      [record, record],
      { ...record, name: "@someone/pi-mcp-adapter" },
      { ...record, version: "latest" },
      { ...record, repository: {} },
      { ...record, dist: { integrity: "sha1-not-supported" } },
    ]) {
      assert.throws(
        () =>
          publishedMetadata(entry, [], {
            env: { ...baseEnv, FAKE_STDOUT: JSON.stringify(invalid) },
          }),
        /Invalid published npm metadata for @fitchmultz\/pi-mcp-adapter/,
      );
    }
  });

  await t.test("forwards output on non-zero exit", (sub) => {
    const out = captureOutput(sub);
    assert.throws(
      () =>
        publishedMetadata(entry, [], {
          env: {
            ...baseEnv,
            FAKE_EXIT: "1",
            FAKE_STDOUT: '{"error":{"code":"E404"}}',
            FAKE_STDERR: "npm error code E404",
          },
        }),
      /npm exited 1/,
    );
    assert.equal(out.stdout(), '{"error":{"code":"E404"}}\n');
    assert.equal(out.stderr(), "npm error code E404\n");
  });

  await t.test("forwards output and wraps SyntaxError on invalid JSON", (sub) => {
    const out = captureOutput(sub);
    assert.throws(
      () =>
        publishedMetadata(entry, [], {
          env: { ...baseEnv, FAKE_STDOUT: "{not json}", FAKE_STDERR: "npm diagnostic" },
        }),
      (error) => {
        assert.ok(error instanceof SyntaxError && error.cause instanceof SyntaxError);
        assert.equal(error.message, `Invalid JSON from npm view ${entry.npmPackage}@latest`);
        return true;
      },
    );
    assert.equal(out.stdout(), "{not json}\n");
    assert.equal(out.stderr(), "npm diagnostic\n");
  });

  await t.test("forwards partial output on subprocess timeout", (sub) => {
    const out = captureOutput(sub);
    assert.throws(
      () =>
        publishedMetadata(entry, [], {
          env: {
            ...baseEnv,
            FAKE_STDOUT: "partial-stdout",
            FAKE_STDERR: "partial-stderr",
            FAKE_SLEEP: "5",
          },
          timeout: 500,
        }),
      { code: "ETIMEDOUT" },
    );
    assert.equal(out.stdout(), "partial-stdout\n");
    assert.equal(out.stderr(), "partial-stderr\n");
  });
});
