import { sha256Hex } from "../../scripts/json-io.mjs";
import { codingAgent, NPM_REGISTRY } from "../../scripts/npm-registry.mjs";

/** @param {string} bytes */
const digest = (bytes) => sha256Hex(Buffer.from(bytes));
const api = "https://api.github.com/repos/earendil-works/pi";

/** @param {Map<string, string>} responses @param {string} tag @param {string} sourceRef @param {string | undefined} fault */
function tagObjects(responses, tag, sourceRef, fault) {
  const ref = `${api}/git/ref/tags/${tag}`;
  const firstTag = "b".repeat(40);
  const secondTag = "c".repeat(40);
  const commit = { type: "commit", sha: sourceRef };
  const annotation = { type: "tag", sha: firstTag };
  /** @param {string} url @param {{type: string, sha: string}} object */
  const gitObject = (url, object) => responses.set(url, JSON.stringify({ object }));
  if (fault === "malformed tag SHA") {
    gitObject(ref, { type: "tag", sha: "../unexpected" });
  } else if (fault === "annotated tag" || fault === "chained tags" || fault === "tag cycle") {
    gitObject(ref, annotation);
    gitObject(
      `${api}/git/tags/${firstTag}`,
      fault === "annotated tag" ? commit : { type: "tag", sha: secondTag },
    );
    gitObject(`${api}/git/tags/${secondTag}`, fault === "tag cycle" ? annotation : commit);
  } else {
    gitObject(ref, commit);
  }
}

/** @param {string} name @param {string} bytes @param {string} url @param {string | undefined} fault */
function releaseAsset(name, bytes, url, fault) {
  return {
    name,
    browser_download_url: fault === "asset URL" ? `${url}.bak` : url,
    digest:
      fault === "malformed asset digest"
        ? "sha256:bad"
        : `sha256:${fault === "asset digest" ? "0".repeat(64) : digest(bytes)}`,
  };
}

// Supply the same npm cohort, GitHub assets and tagged source files to planning and installation.
/** @param {string} [version] @param {string} [fault] */
export function officialHost(version = "9.8.7", fault) {
  const ai = "@earendil-works/pi-ai";
  const manifest = {
    name: `${codingAgent}-install`,
    version,
    dependencies: { [codingAgent]: version },
  };
  /** @type {Record<string,unknown>} */
  const packages = { "": manifest };
  /** @type {Map<string,string>} */
  const responses = new Map();
  for (const name of [codingAgent, ai]) {
    const dependencies = name === codingAgent ? { [ai]: `^${version}` } : {};
    const tarball = `${NPM_REGISTRY}${name}/fixture.tgz`;
    const metadata = {
      name,
      version,
      dependencies,
      dist: { integrity: "sha512-fixture", tarball },
    };
    const url = `${NPM_REGISTRY}${encodeURIComponent(name)}`;
    responses.set(`${url}/${version}`, JSON.stringify(metadata));
    if (name === codingAgent) {
      responses.set(`${url}/latest`, JSON.stringify(metadata));
    }
    packages[`node_modules/${name}`] = {
      version: fault === "cohort version" ? "0.86.0" : version,
      resolved: tarball,
      dependencies: fault === "cohort declarations" ? { "unexpected-runtime": "*" } : dependencies,
    };
  }
  /** @type {Record<string,string>} */
  const files = {
    "pi-coding-agent-install-package.json": JSON.stringify(manifest),
    "pi-coding-agent-install-package-lock.json": JSON.stringify({ lockfileVersion: 3, packages }),
  };
  const sourceRef = "a".repeat(40);
  for (const [name, bytes] of Object.entries(files)) {
    const path = name.slice("pi-coding-agent-install-".length);
    responses.set(
      `https://raw.githubusercontent.com/earendil-works/pi/${sourceRef}/packages/coding-agent/install-lock/${path}`,
      fault === "source origin" ? "{}" : bytes,
    );
  }
  files["SHA256SUMS"] = Object.entries(files)
    .map(
      ([name, bytes]) => `${fault === "sums mismatch" ? "0".repeat(64) : digest(bytes)}  ${name}`,
    )
    .join(fault === "chained tags" ? "\r\n" : "\n");
  const tag = `v${version}`;
  const assets = [];
  for (const [name, bytes] of Object.entries(files)) {
    if (fault === "missing asset" && name.endsWith("lock.json")) {
      continue;
    }
    const url = `https://github.com/earendil-works/pi/releases/download/${tag}/${name}`;
    responses.set(url, bytes);
    const asset = releaseAsset(name, bytes, url, name.endsWith("lock.json") ? fault : undefined);
    assets.push(asset);
    if (fault === "duplicate asset" && name.endsWith("lock.json")) {
      assets.push(asset);
    }
  }
  tagObjects(responses, tag, sourceRef, fault);
  const release = `${api}/releases/tags/${tag}`;
  responses.set(
    release,
    JSON.stringify({
      tag_name: tag,
      draft: fault === "draft",
      prerelease: fault === "prerelease",
      assets,
    }),
  );
  return (/** @type {string} */ url) => {
    if (url === release && fault === "missing release") {
      return new Response(null, { status: 404 });
    }
    return responses.has(url) ? new Response(responses.get(url)) : undefined;
  };
}
