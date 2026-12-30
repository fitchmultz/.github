import assert from "node:assert/strict";
import test from "node:test";
import {
  githubRelease,
  identity,
  isStableVersion,
  markedSource,
  newer,
  parseReleaseMarker,
  publishedIntegrity,
  registryData,
  releaseMarker,
  sourceMarker,
  versionParts,
} from "../scripts/npm-release-core.mjs";

const entry = {
  repo: "pi-oracle",
  kind: "extension",
  npmPackage: "pi-oracle",
  npmRelease: "automatic",
};
const repository = "fitchmultz/pi-oracle";

/** @param {Record<string,unknown>} [overrides] @returns {Record<string,unknown>} */
function validManifest(overrides = {}) {
  return {
    name: "pi-oracle",
    version: "4.0.1",
    repository: { type: "git", url: `git+https://github.com/${repository}.git` },
    ...overrides,
  };
}

await test("identity() accepts valid manifests and repository URL normalizations", () => {
  const validCases = [
    validManifest(),
    validManifest({ private: false }),
    validManifest({ repository: `https://github.com/${repository}` }),
    validManifest({ repository: `https://github.com/${repository}/` }),
    validManifest({ repository: { url: `git+https://github.com/${repository}.git/` } }),
    validManifest({
      publishConfig: {
        registry: "https://registry.npmjs.org/",
        "@fitchmultz:registry": "https://registry.npmjs.org",
        tag: "latest",
        access: "public",
        provenance: true,
      },
    }),
  ];
  for (const manifest of validCases) {
    assert.deepEqual(identity(entry, repository, manifest), {
      name: "pi-oracle",
      version: "4.0.1",
    });
  }
});

await test("identity() rejects invalid channel, name, private, version, and repository fields", () => {
  /** @type {[import("../scripts/common.mjs").FleetEntry | undefined, Record<string,unknown>, RegExp][]} */
  const cases = [
    [undefined, validManifest(), /no enabled, owned npm release channel/],
    [{ ...entry, npmRelease: "manual" }, validManifest(), /no enabled, owned npm release channel/],
    [{ ...entry, npmPackage: "" }, validManifest(), /no enabled, owned npm release channel/],
    [entry, validManifest({ name: "other-pkg" }), /Package name differs/],
    [entry, validManifest({ private: true }), /Private packages/],
    [entry, validManifest({ private: "true" }), /Private packages/],
    [entry, validManifest({ private: "false" }), /Private packages/],
    [entry, validManifest({ private: 0 }), /Private packages/],
    [entry, validManifest({ private: null }), /Private packages/],
    [entry, validManifest({ version: "4.0.1-rc.1" }), /stable x\.y\.z/],
    [entry, validManifest({ version: "04.0.1" }), /stable x\.y\.z/],
    [entry, validManifest({ version: 401 }), /stable x\.y\.z/],
    [
      entry,
      validManifest({ repository: { url: "https://github.com/other/pi-oracle.git" } }),
      /repository identity/,
    ],
    [entry, validManifest({ repository: {} }), /repository identity/],
    [
      entry,
      validManifest({ repository: `http://github.com/${repository}` }),
      /repository identity/,
    ],
    [
      entry,
      validManifest({ repository: `git+ssh://github.com/${repository}` }),
      /repository identity/,
    ],
    [
      entry,
      validManifest({ repository: `https://github.com/${repository}?ref=main` }),
      /repository identity/,
    ],
  ];
  for (const [channel, manifest, pattern] of cases) {
    assert.throws(() => identity(channel, repository, manifest), pattern);
  }
});

await test("identity() rejects credential-shaped, non-public registry, and forbidden publishConfig keys", () => {
  const credentialKeys = [
    "auth",
    "_authToken",
    "password",
    "username",
    "token",
    "otp",
    "certfile",
    "keyfile",
  ];
  for (const key of credentialKeys) {
    assert.throws(
      () => identity(entry, repository, validManifest({ publishConfig: { [key]: "secret" } })),
      /Credential-shaped publishConfig/,
      key,
    );
    assert.throws(
      () =>
        identity(
          entry,
          repository,
          validManifest({ publishConfig: { nested: [{ [key]: "secret" }] } }),
        ),
      /Credential-shaped publishConfig/,
      `nested ${key}`,
    );
  }

  const forbiddenKeys = [
    "provenance-file",
    "dry-run",
    "strict-ssl",
    "proxy",
    "https-proxy",
    "http-proxy",
    "noproxy",
    "ca",
    "cafile",
    "cert",
    "key",
    "userconfig",
    "globalconfig",
    "replace-registry-host",
    "ignore-scripts",
  ];
  for (const key of forbiddenKeys) {
    assert.throws(
      () => identity(entry, repository, validManifest({ publishConfig: { [key]: "value" } })),
      /Forbidden publishConfig key/,
      key,
    );
    assert.throws(
      () =>
        identity(
          entry,
          repository,
          validManifest({ publishConfig: { nested: { [key.toUpperCase()]: "value" } } }),
        ),
      /Forbidden publishConfig key/,
      `upper nested ${key}`,
    );
  }

  /** @type {[Record<string,unknown>, RegExp][]} */
  const configCases = [
    [{ registry: "https://evil.example/" }, /Only the public npm registry/],
    [{ "@fitchmultz:registry": "https://evil.example/" }, /Only the public npm registry/],
    [{ registry: 123 }, /Only the public npm registry/],
    [{ tag: "next" }, /Only the latest channel/],
    [{ tag: "" }, /Only the latest channel/],
    [{ tag: null }, /Only the latest channel/],
    [{ access: "restricted" }, /Only public publishing/],
    [{ access: "" }, /Only public publishing/],
    [{ access: null }, /Only public publishing/],
    [{ provenance: false }, /require npm provenance/],
    [{ provenance: "true" }, /require npm provenance/],
    [{ provenance: "false" }, /require npm provenance/],
    [{ provenance: 0 }, /require npm provenance/],
    [{ provenance: null }, /require npm provenance/],
    [{ provenance: {} }, /require npm provenance/],
  ];
  for (const [publishConfig, pattern] of configCases) {
    assert.throws(() => identity(entry, repository, validManifest({ publishConfig })), pattern);
  }
  for (const publishConfig of [[], "public", false, 42]) {
    assert.throws(
      () => identity(entry, repository, validManifest({ publishConfig })),
      /Expected a JSON object/,
    );
  }
});

await test("registryData() ignores prototype keys and missing versions in dist-tags.latest", () => {
  const base = {
    name: "pi-oracle",
    maintainers: [{ name: "fitchmultz" }],
    versions: { "4.0.0": { name: "pi-oracle", version: "4.0.0" } },
  };
  assert.equal(
    registryData({ ...base, "dist-tags": { latest: "4.0.0" } }, "pi-oracle").latest,
    "4.0.0",
  );
  assert.deepEqual(registryData({ name: base.name, maintainers: base.maintainers }, base.name), {
    versions: {},
    latest: undefined,
  });
  for (const tag of ["__proto__", "constructor", "toString", "valueOf", "9.9.9", 400, null]) {
    const result = registryData({ ...base, "dist-tags": { latest: tag } }, "pi-oracle");
    assert.equal(result.latest, undefined, `expected undefined for tag ${String(tag)}`);
  }
  assert.throws(() => registryData({ ...base, name: "other" }, "pi-oracle"));
  assert.throws(
    () => registryData({ ...base, maintainers: [{ name: "other" }] }, "pi-oracle"),
    /not maintained by fitchmultz/,
  );
  assert.throws(() => registryData({ ...base, maintainers: [] }, base.name), /not maintained/);
  assert.throws(() => registryData({ ...base, maintainers: {} }, base.name), /Expected an array/);
  for (const value of [
    null,
    { ...base, maintainers: ["fitchmultz"] },
    { ...base, versions: [] },
    { ...base, "dist-tags": "latest" },
  ]) {
    assert.throws(() => registryData(value, base.name), /Expected a JSON object/);
  }
});

await test("githubRelease() defaults omitted booleans to false and rejects non-booleans", () => {
  assert.deepEqual(githubRelease({ tag_name: "v4.0.1" }), {
    tag_name: "v4.0.1",
    draft: false,
    prerelease: false,
    body: "",
    assets: [],
  });
  assert.deepEqual(
    githubRelease({ tag_name: "v4.0.1", draft: true, prerelease: false, body: "notes" }),
    {
      tag_name: "v4.0.1",
      draft: true,
      prerelease: false,
      body: "notes",
      assets: [],
    },
  );
  for (const bad of ["false", "true", 0, 1, null, {}]) {
    assert.throws(
      () => githubRelease({ tag_name: "v4.0.1", draft: bad }),
      /draft must be a boolean/,
    );
    assert.throws(
      () => githubRelease({ tag_name: "v4.0.1", prerelease: bad }),
      /prerelease must be a boolean/,
    );
  }
  const assets = [{ name: "package.tgz", id: 1 }];
  assert.deepEqual(githubRelease({ tag_name: "v4.0.1", body: null, assets }), {
    tag_name: "v4.0.1",
    draft: false,
    prerelease: false,
    body: "",
    assets,
  });
  assert.throws(() => githubRelease({ tag_name: "v4.0.1", assets: {} }), /Expected an array/);
  assert.throws(
    () => githubRelease({ tag_name: "v4.0.1", assets: [null] }),
    /Expected a JSON object/,
  );
  assert.throws(() => githubRelease({ body: "missing tag" }), /Expected a string/);
  assert.throws(() => githubRelease({ tag_name: "v4.0.1", body: 1 }), /Expected a string/);
});

await test("publishedIntegrity() returns only string dist.integrity values", () => {
  assert.equal(publishedIntegrity({ dist: { integrity: "sha512-abc123==" } }), "sha512-abc123==");
  for (const value of [
    undefined,
    null,
    "sha512-abc",
    {},
    { dist: null },
    { dist: {} },
    { dist: { integrity: 123 } },
    { dist: { integrity: true } },
    { dist: { integrity: {} } },
  ]) {
    assert.equal(publishedIntegrity(value), undefined);
  }
});

await test("sourceMarker/markedSource and releaseMarker/parseReleaseMarker enforce standalone unambiguous lines", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const sriA = "sha512-AAAA==";
  const sriB = "sha512-BBBB==";

  assert.equal(markedSource(sourceMarker(shaA)), shaA);
  assert.equal(markedSource(`Notes\r\n\r\n${sourceMarker(shaA)}\r\n`), shaA);
  assert.equal(markedSource(`prefix ${sourceMarker(shaA)}`), undefined);
  assert.equal(markedSource(`${sourceMarker(shaA)} suffix`), undefined);
  assert.equal(markedSource(`${sourceMarker(shaA)}\n${sourceMarker(shaB)}`), undefined);
  assert.equal(markedSource(`${sourceMarker(shaA)}\n${sourceMarker(shaA)}`), undefined);
  assert.equal(markedSource(null), undefined);

  assert.deepEqual(parseReleaseMarker(releaseMarker(shaA, sriA)), {
    source: shaA,
    integrity: sriA,
  });
  assert.deepEqual(parseReleaseMarker(`Notes\r\n${releaseMarker(shaA, sriA)}\r\n`), {
    source: shaA,
    integrity: sriA,
  });
  assert.equal(parseReleaseMarker(`prefix ${releaseMarker(shaA, sriA)}`), undefined);
  assert.equal(parseReleaseMarker(`${releaseMarker(shaA, sriA)} suffix`), undefined);
  assert.equal(
    parseReleaseMarker(`${releaseMarker(shaA, sriA)}\n${releaseMarker(shaA, sriA)}`),
    undefined,
  );
  assert.equal(
    parseReleaseMarker(`${releaseMarker(shaA, sriA)}\n${releaseMarker(shaB, sriB)}`),
    undefined,
  );
  assert.equal(parseReleaseMarker(undefined), undefined);
  for (const sha of [shaA.slice(1), `${shaA}a`, shaA.toUpperCase()]) {
    assert.equal(markedSource(sourceMarker(sha)), undefined);
    assert.equal(parseReleaseMarker(releaseMarker(sha, sriA)), undefined);
  }
  assert.equal(parseReleaseMarker(releaseMarker(shaA, "sha256-AAAA==")), undefined);
});

await test("stable versions require canonical safe integers and compare major, minor, then patch", () => {
  assert.deepEqual(versionParts("1.2.3"), [1, 2, 3]);
  assert.deepEqual(versionParts("0.9007199254740991.0"), [0, Number.MAX_SAFE_INTEGER, 0]);
  for (const value of ["0.0.0", "1.2.3", "0.9007199254740991.0"]) {
    assert.ok(isStableVersion(value));
  }
  for (const value of [null, 123, "01.2.3", "1.02.3", "1.2.03", "1.2.3-rc.1", "1.2.3+build"]) {
    assert.equal(isStableVersion(value), false);
    assert.throws(() => versionParts(value), /stable x\.y\.z/);
  }
  for (const value of ["9007199254740992.0.0", "0.9007199254740992.0", "0.0.9007199254740992"]) {
    assert.equal(isStableVersion(value), false);
    assert.throws(() => versionParts(value), /safe integer range/);
  }
  for (const [candidate, latest] of /** @type {const} */ ([
    ["2.0.0", "1.99.99"],
    ["1.10.0", "1.9.99"],
    ["1.2.4", "1.2.3"],
  ])) {
    assert.equal(newer(candidate, latest), true);
    assert.equal(newer(latest, candidate), false);
  }
  assert.equal(newer("1.2.3", "1.2.3"), false);
});
