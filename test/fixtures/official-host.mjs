import { createHash } from "node:crypto";
import { codingAgent } from "../../scripts/common.mjs";

/** @param {string} bytes */
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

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
    const tarball = `https://registry.npmjs.org/${name}/fixture.tgz`;
    const metadata = {
      name,
      version,
      dependencies,
      dist: { integrity: "sha512-fixture", tarball },
    };
    const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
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
  files.SHA256SUMS = Object.entries(files)
    .map(([name, bytes]) => `${digest(bytes)}  ${name}`)
    .join("\n");
  const tag = `v${version}`;
  const assets = [];
  for (const [name, bytes] of Object.entries(files)) {
    if (fault === "missing asset" && name.endsWith("lock.json")) {
      continue;
    }
    const url = `https://github.com/earendil-works/pi/releases/download/${tag}/${name}`;
    responses.set(url, bytes);
    assets.push({
      name,
      browser_download_url: url,
      digest: `sha256:${fault === "asset digest" && name.endsWith("lock.json") ? "0".repeat(64) : digest(bytes)}`,
    });
  }
  const api = "https://api.github.com/repos/earendil-works/pi";
  responses.set(
    `${api}/git/ref/tags/${tag}`,
    JSON.stringify({ object: { type: "commit", sha: sourceRef } }),
  );
  const release = `${api}/releases/tags/${tag}`;
  responses.set(
    release,
    JSON.stringify({ tag_name: tag, draft: false, prerelease: false, assets }),
  );
  return (/** @type {string} */ url) => {
    if (url === release && fault === "missing release") {
      return new Response(null, { status: 404 });
    }
    return responses.has(url) ? new Response(responses.get(url)) : undefined;
  };
}
