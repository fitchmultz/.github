import {
  readObject as read,
  sha512Sri as integrity,
  writeJson as write,
} from "../../scripts/json-io.mjs";
import { codingAgent } from "../../scripts/npm-registry.mjs";
import { readArray, readRecord, records } from "../../scripts/validation.mjs";
import { isolatedEnvironment } from "../../scripts/workspace.mjs";
import { sourceMarker } from "../../scripts/npm-release-core.mjs";
import { packPackage } from "../../scripts/npm-package.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/npm-version.mjs", import.meta.url));
const api = fileURLToPath(new URL("./npm-version-api.mjs", import.meta.url));
const repository = "fitchmultz/pi-oracle";
const gitConfig = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

function gitEnvironment() {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, ...gitConfig };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_PREFIX",
  ]) {
    delete env[key];
  }
  return env;
}

/** @param {string} executable @param {string[]} args @param {string} cwd */
function command(executable, args, cwd) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: gitEnvironment(),
  });
  success(result);
  return result.stdout.trim();
}
/** @param {string} cwd @param {...string} args */
const git = (cwd, ...args) => command("git", args, cwd);

/** @param {import("node:test").TestContext} t @param {{unreleased?:boolean,repo?:string,packageName?:string,exports?:object}} [options] */
function fixture(
  t,
  {
    unreleased = true,
    repo = repository,
    packageName = "pi-oracle",
    exports: manifestExports,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "npm-version-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const remote = join(root, "remote.git");
  const writer = join(root, "writer");
  const statePath = join(root, "github.json");
  const log = join(root, "github.log");
  const output = join(root, "output");
  mkdirSync(source);
  const manifest = {
    name: packageName,
    version: "4.0.0",
    description: "Original description",
    license: "MIT",
    author: "Original author",
    contributors: ["Original contributor"],
    repository: { type: "git", url: `git+https://github.com/${repo}.git` },
    ...(manifestExports ? { exports: manifestExports } : {}),
  };
  write(join(source, "package.json"), manifest);
  write(join(source, "package-lock.json"), {
    name: manifest.name,
    version: manifest.version,
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: manifest.name, version: manifest.version } },
  });
  writeFileSync(
    join(source, "CHANGELOG.md"),
    `# Changes\n\n${unreleased ? "## Unreleased\n\n### Changed\n\nA real pending change.\nA second pending change.\n\n" : ""}## 4.0.0\n\nPrevious release.\n`,
  );
  git(source, "init", "--quiet", "--initial-branch=main");
  git(source, "config", "user.name", "Release test");
  git(source, "config", "user.email", "release-test@example.invalid");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Previously released source");
  git(source, "tag", "v4.0.0");
  mkdirSync(join(source, ".github", "workflows"), { recursive: true });
  writeFileSync(join(source, ".github", "workflows", "npm-version.yml"), "name: npm version\n");
  writeFileSync(join(source, "integration.txt"), "Release integration\n");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "Initial source");
  const first = git(source, "rev-parse", "HEAD");
  git(root, "clone", "--quiet", "--bare", source, remote);
  git(source, "remote", "add", "origin", remote);
  git(root, "clone", "--quiet", remote, writer);
  git(writer, "config", "user.name", "Release test");
  git(writer, "config", "user.email", "release-test@example.invalid");
  writeFileSync(log, "");
  write(statePath, {
    botCommits: [],
    unverifiedCommits: [],
    releases: [{ tag_name: "v4.0.0", draft: false }],
    runs: [],
    registry: {
      name: manifest.name,
      maintainers: [{ name: "fitchmultz" }],
      "dist-tags": { latest: manifest.version },
      versions: { [manifest.version]: manifest },
    },
  });
  const env = {
    ...gitEnvironment(),
    NODE_OPTIONS: `--import=${api}`,
    GITHUB_ACTIONS: "true",
    GITHUB_REF: "refs/heads/main",
    GITHUB_REPOSITORY: repo,
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/npm-version.yml@refs/heads/main`,
    GH_TOKEN: "read-fixture",
    RELEASE_GH_TOKEN: "app-fixture",
    GITHUB_OUTPUT: output,
    FAKE_GITHUB_STATE: statePath,
    FAKE_GITHUB_REMOTE: remote,
    FAKE_GITHUB_LOG: log,
    npm_config_cache: join(root, "npm-cache"),
  };
  const state = () => {
    const data = read(statePath);
    const registry = readRecord(data["registry"]);
    const versions = Object.fromEntries(
      Object.entries(readRecord(registry["versions"])).map(([key, value]) => [
        key,
        readRecord(value),
      ]),
    );
    return {
      ...data,
      registry: { ...registry, versions, "dist-tags": readRecord(registry["dist-tags"]) },
      releases: records(data["releases"]),
      runs: records(data["runs"]),
      artifacts: records(data["artifacts"] ?? []),
      botCommits: readArray(data["botCommits"]),
    };
  };
  /** @param {Record<string,unknown>} value */
  const setState = (value) => write(statePath, value);
  /** @param {string[]} args @param {string} [event] @param {NodeJS.ProcessEnv} [environment] */
  const invoke = (args, event = "push", environment = {}) => {
    writeFileSync(output, "");
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, GITHUB_EVENT_NAME: event, GITHUB_SHA: ref(), ...environment },
    });
    if (result.error) {
      throw result.error;
    }
    return result;
  };
  /** @param {string} [event] @param {string[]} [extra] */
  const reconcile = (event, extra = []) =>
    invoke(
      [
        "reconcile",
        "--source",
        source,
        "--app-slug",
        "pi-durable",
        ...(repo === repository ? ["--package-qualified"] : []),
        ...extra,
      ],
      event,
    );
  /** @param {...string} args */
  const remoteGit = (...args) => git(root, "--git-dir", remote, ...args);
  const ref = (branch = "main") => remoteGit("rev-parse", `refs/heads/${branch}`);
  const version = () => readRecord(JSON.parse(remoteGit("show", "main:package.json")))["version"];
  /** @param {string} text @param {string} [note] */
  const advance = (text, note) => {
    git(writer, "pull", "--quiet", "--ff-only", "origin", "main");
    writeFileSync(join(writer, "change.txt"), text);
    if (note !== undefined && note !== "") {
      const path = join(writer, "CHANGELOG.md");
      const current = readFileSync(path, "utf8");
      if (/^## Unreleased$/m.test(current)) {
        writeFileSync(
          path,
          current.replace("## Unreleased\n", () => `## Unreleased\n\n${note}\n`),
        );
      } else {
        writeFileSync(
          path,
          current.replace("# Changes\n\n", () => `# Changes\n\n## Unreleased\n\n${note}\n\n`),
        );
      }
    }
    git(writer, "add", ".");
    git(writer, "commit", "--quiet", "-m", text);
    git(writer, "push", "--quiet", "origin", "main");
    return git(writer, "rev-parse", "HEAD");
  };
  return {
    root,
    source,
    remote,
    writer,
    state,
    setState,
    invoke,
    reconcile,
    remoteGit,
    ref,
    version,
    advance,
    output,
    log,
    first,
  };
}

/** @param {import("node:child_process").SpawnSyncReturns<string>} result */
function success(result) {
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, result.stderr);
}

/** @param {ReturnType<typeof fixture>} f @param {string} bump @param {string} version @param {string} source */
function recordFailedRelease(f, bump, version, source, event = "push") {
  git(f.writer, "fetch", "--quiet", "origin", "main");
  git(f.writer, "tag", "-a", `v${version}`, bump, "-m", "Original candidate");
  git(f.writer, "push", "--quiet", "origin", `v${version}`);
  {
    const s = f.state();

    const id = 99 + s.runs.length;
    s.runs.unshift({
      id,
      head_sha: bump,
      head_branch: "main",
      event,
      status: "completed",
      conclusion: "failure",
    });

    s.artifacts.push({ run_id: id, name: `npm-candidate-${bump}`, expired: false });
    s.releases.push({
      id: 27 + s.releases.length,
      tag_name: `v${version}`,
      draft: true,
      body: `<!-- pi-npm-release: ${bump} sha512-original -->\n${sourceMarker(source)}`,
      assets: [{ id: 28 + s.releases.length, name: "original.tgz", digest: "sha256:original" }],
    });
    f.setState(s);
  }
}

/** @param {ReturnType<typeof fixture>} f @param {string} bump @param {string} version @param {string} source */
function completeRelease(f, bump, version, source, sri = `sha512-${version}`) {
  git(f.writer, "fetch", "--quiet", "origin", "main");
  git(f.writer, "tag", "-f", `v${version}`, bump);
  git(f.writer, "push", "--quiet", "-f", "origin", `v${version}`);
  {
    const s = f.state();

    s.registry.versions[version] = {
      ...s.registry.versions["4.0.0"],
      version,
      dist: { integrity: sri },
    };
    s.registry["dist-tags"]["latest"] = version;
    s.releases = [
      ...s.releases.filter((release) => release["tag_name"] !== `v${version}`),
      {
        tag_name: `v${version}`,
        draft: false,
        body: `<!-- pi-npm-release: ${bump} ${sri} -->\n${sourceMarker(source)}`,
      },
    ];
    f.setState(s);
  }
}

/** @param {ReturnType<typeof fixture>} f @param {string[]} [args] */
function failedRelease(f, args = [], event = "push") {
  success(f.reconcile(undefined, args));
  const bump = f.ref("main");
  recordFailedRelease(f, bump, "4.0.1", f.first, event);
  return bump;
}

/** @param {ReturnType<typeof fixture>} f @param {string} [head] */
function rawChangelog(f, head = f.ref("main")) {
  const result = spawnSync("git", ["--git-dir", f.remote, "show", `${head}:CHANGELOG.md`], {
    encoding: "utf8",
    env: gitEnvironment(),
  });
  success(result);
  return result.stdout;
}

/** @param {import("node:test").TestContext} t @param {string} modules */
function crossDeviceModules(t, modules) {
  const rename = fs.renameSync;
  const mock = t.mock.method(
    fs,
    "renameSync",
    (
      /** @type {import("node:fs").PathLike} */ from,
      /** @type {import("node:fs").PathLike} */ to,
    ) => {
      if (from === modules) {
        throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      }
      rename(from, to);
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return mock;
}

/** @param {string} root @param {string} directory */
function packFixture(root, directory) {
  const env = { ...isolatedEnvironment(root), npm_config_cache: join(root, "npm-cache") };
  const { filename } = packPackage(directory, root, env);
  return join(root, filename);
}

/** @param {string} root */
function officialHostFixture(root) {
  const version = "9.8.7";
  const typebox = "typebox";
  const manifest = {
    name: `${codingAgent}-install`,
    version,
    dependencies: { [codingAgent]: version },
  };
  /** @type {Record<string,unknown>} */
  const packages = { "": manifest };
  /** @type {Record<string,string>} */
  const responses = {};
  for (const name of [codingAgent, typebox]) {
    const directory = join(root, name.replace("/", "-"));
    mkdirSync(join(directory, "dist"), { recursive: true });
    const fields =
      name === codingAgent
        ? { bin: { pi: "dist/cli.js" }, dependencies: { typebox: version } }
        : {};
    write(join(directory, "package.json"), { name, version, ...fields });
    writeFileSync(join(directory, "dist", "index.js"), "module.exports = true;\n");
    writeFileSync(join(directory, "dist", "cli.js"), "#!/usr/bin/env node\n");
    const packed = packFixture(root, directory);
    success(
      spawnSync("npm", ["cache", "add", packed], {
        cwd: root,
        encoding: "utf8",
        env: { ...isolatedEnvironment(root), npm_config_cache: join(root, "npm-cache") },
      }),
    );
    const tarball = `https://registry.npmjs.org/${name}/fixture.tgz`;
    const sri = integrity(readFileSync(packed));
    packages[`node_modules/${name}`] = { version, resolved: tarball, integrity: sri, ...fields };
    responses[`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`] = JSON.stringify({
      name,
      version,
      dist: { tarball, integrity: sri },
      ...fields,
    });
  }
  const tag = `v${version}`;
  const sha = "a".repeat(40);
  const release = `https://github.com/earendil-works/pi/releases/download/${tag}`;
  const hostApi = "https://api.github.com/repos/earendil-works/pi";
  const files = [
    ["package.json", JSON.stringify(manifest)],
    ["package-lock.json", JSON.stringify({ lockfileVersion: 3, packages })],
  ];
  /** @type {string[]} */
  const sums = [];
  const entries = files.map(([file, bytes]) => {
    assert.ok(file !== undefined && bytes !== undefined);
    const name = `pi-coding-agent-install-${file}`;
    responses[
      `https://raw.githubusercontent.com/earendil-works/pi/${sha}/packages/coding-agent/install-lock/${file}`
    ] = bytes;
    sums.push(`${createHash("sha256").update(bytes).digest("hex")}  ${name}`);
    return [name, bytes];
  });
  entries.push(["SHA256SUMS", sums.join("\n")]);
  const assets = entries.map(([name, bytes]) => {
    assert.ok(name !== undefined && bytes !== undefined);
    const url = `${release}/${name}`;
    responses[url] = bytes;
    return {
      name,
      browser_download_url: url,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    };
  });
  responses[`${hostApi}/releases/tags/${tag}`] = JSON.stringify({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets,
  });
  responses[`${hostApi}/git/ref/tags/${tag}`] = JSON.stringify({ object: { type: "commit", sha } });
  return responses;
}

export {
  fixture,
  git,
  read,
  write,
  success,
  failedRelease,
  recordFailedRelease,
  completeRelease,
  crossDeviceModules,
  integrity,
  rawChangelog,
  officialHostFixture,
  packFixture,
};
