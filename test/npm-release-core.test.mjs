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
const manifest = (overrides = {}) => ({
  name: "pi-oracle",
  version: "4.0.1",
  repository: { type: "git", url: `git+https://github.com/${repository}.git` },
  ...overrides,
});

await test("identity() accepts valid manifests and normalized repository URLs", () => {
  for (const overrides of [
    {},
    { private: false },
    { repository: `https://github.com/${repository}/` },
    { repository: { url: `git+https://github.com/${repository}.git/` } },
    {
      publishConfig: {
        registry: "https://registry.npmjs.org/",
        "@fitchmultz:registry": "https://registry.npmjs.org",
        tag: "latest",
        access: "public",
        provenance: true,
      },
    },
  ]) {
    assert.deepEqual(identity(entry, repository, manifest(overrides)), {
      name: "pi-oracle",
      version: "4.0.1",
    });
  }
});

await test("identity() rejects invalid channel, identity, version, repository, and publishConfig fields", () => {
  for (const channel of [
    undefined,
    { ...entry, npmRelease: "manual" },
    { ...entry, npmPackage: "" },
  ]) {
    assert.throws(
      () => identity(channel, repository, manifest()),
      /no enabled, owned npm release channel/,
    );
  }
  /** @type {readonly [Record<string,unknown>, RegExp][]} */
  const badManifests = [
    [{ name: "other-pkg" }, /Package name differs/],
    [{ private: true }, /Private packages/],
    [{ private: "false" }, /Private packages/],
    [{ version: "4.0.1-rc.1" }, /stable x\.y\.z/],
    [{ version: "04.0.1" }, /stable x\.y\.z/],
    [{ repository: { url: "https://github.com/other/pi-oracle.git" } }, /repository identity/],
    [{ repository: {} }, /repository identity/],
    [{ repository: `http://github.com/${repository}` }, /repository identity/],
    [{ repository: `https://github.com/${repository}?ref=main` }, /repository identity/],
    [{ publishConfig: [] }, /Expected a JSON object/],
    [{ publishConfig: { registry: "https://evil.example/" } }, /Only the public npm registry/],
    [
      { publishConfig: { "@fitchmultz:registry": "https://evil.example/" } },
      /Only the public npm registry/,
    ],
    [{ publishConfig: { registry: 123 } }, /Only the public npm registry/],
    [{ publishConfig: { tag: "next" } }, /Only the latest channel/],
    [{ publishConfig: { access: "restricted" } }, /Only public publishing/],
    [{ publishConfig: { provenance: false } }, /require npm provenance/],
    [{ publishConfig: { provenance: "true" } }, /require npm provenance/],
    [{ publishConfig: { nested: [{ _authToken: "secret" }] } }, /Credential-shaped publishConfig/],
    [{ publishConfig: { nested: { "IGNORE-SCRIPTS": "value" } } }, /Forbidden publishConfig key/],
  ];
  for (const [overrides, pattern] of badManifests) {
    assert.throws(() => identity(entry, repository, manifest(overrides)), pattern);
  }
  for (const key of [
    "auth",
    "_authToken",
    "password",
    "username",
    "token",
    "otp",
    "certfile",
    "keyfile",
  ]) {
    assert.throws(
      () => identity(entry, repository, manifest({ publishConfig: { [key]: "s" } })),
      /Credential-shaped/,
      key,
    );
  }
  for (const key of [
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
  ]) {
    assert.throws(
      () => identity(entry, repository, manifest({ publishConfig: { [key]: "v" } })),
      /Forbidden publishConfig key/,
      key,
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
  for (const tag of ["__proto__", "constructor", "9.9.9", null]) {
    assert.equal(
      registryData({ ...base, "dist-tags": { latest: tag } }, "pi-oracle").latest,
      undefined,
    );
  }
  assert.throws(() => registryData({ ...base, name: "other" }, "pi-oracle"));
  assert.throws(
    () => registryData({ ...base, maintainers: [{ name: "other" }] }, "pi-oracle"),
    /not maintained/,
  );
  assert.throws(() => registryData({ ...base, maintainers: [] }, base.name), /not maintained/);
  assert.throws(() => registryData({ ...base, versions: [] }, base.name), /Expected a JSON object/);
});

await test("githubRelease() and publishedIntegrity() normalize optional fields and reject malformed types", () => {
  assert.deepEqual(githubRelease({ tag_name: "v4.0.1" }), {
    tag_name: "v4.0.1",
    draft: false,
    prerelease: false,
    body: "",
    assets: [],
  });
  const assets = [{ name: "package.tgz", id: 1 }];
  assert.deepEqual(
    githubRelease({ tag_name: "v4.0.1", draft: true, prerelease: false, body: null, assets }),
    { tag_name: "v4.0.1", draft: true, prerelease: false, body: "", assets },
  );
  for (const bad of ["false", null]) {
    assert.throws(
      () => githubRelease({ tag_name: "v4.0.1", draft: bad }),
      /draft must be a boolean/,
    );
    assert.throws(
      () => githubRelease({ tag_name: "v4.0.1", prerelease: bad }),
      /prerelease must be a boolean/,
    );
  }
  assert.throws(() => githubRelease({ body: "missing tag" }), /Expected a string/);
  assert.throws(() => githubRelease({ tag_name: "v4.0.1", assets: {} }), /Expected an array/);

  assert.equal(publishedIntegrity({ dist: { integrity: "sha512-abc123==" } }), "sha512-abc123==");
  for (const value of [undefined, {}, { dist: null }, { dist: { integrity: 123 } }]) {
    assert.equal(publishedIntegrity(value), undefined);
  }
});

await test("sourceMarker/markedSource and releaseMarker/parseReleaseMarker enforce standalone unambiguous lines", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const sriA = "sha512-AAAA==";
  const sriB = "sha512-BBBB==";

  assert.equal(markedSource(`Notes\r\n\r\n${sourceMarker(shaA)}\r\n`), shaA);
  for (const text of [
    null,
    `prefix ${sourceMarker(shaA)}`,
    `${sourceMarker(shaA)} suffix`,
    `${sourceMarker(shaA)}\n${sourceMarker(shaB)}`,
    `${sourceMarker(shaA)}\n${sourceMarker(shaA)}`,
    sourceMarker(shaA.slice(1)),
    sourceMarker(shaA.toUpperCase()),
  ]) {
    assert.equal(markedSource(text), undefined);
  }

  assert.deepEqual(parseReleaseMarker(`Notes\r\n${releaseMarker(shaA, sriA)}\r\n`), {
    source: shaA,
    integrity: sriA,
  });
  for (const text of [
    undefined,
    `prefix ${releaseMarker(shaA, sriA)}`,
    `${releaseMarker(shaA, sriA)} suffix`,
    `${releaseMarker(shaA, sriA)}\n${releaseMarker(shaB, sriB)}`,
    `${releaseMarker(shaA, sriA)}\n${releaseMarker(shaA, sriA)}`,
    releaseMarker(shaA.toUpperCase(), sriA),
    releaseMarker(shaA, "sha256-AAAA=="),
  ]) {
    assert.equal(parseReleaseMarker(text), undefined);
  }
});

await test("stable versions require canonical safe integers and compare major, minor, then patch", () => {
  assert.deepEqual(versionParts("1.2.3"), [1, 2, 3]);
  assert.deepEqual(versionParts("0.9007199254740991.0"), [0, Number.MAX_SAFE_INTEGER, 0]);
  assert.ok(isStableVersion("0.0.0"));
  for (const value of [null, "01.2.3", "1.2.3-rc.1", "1.2.3+build"]) {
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
