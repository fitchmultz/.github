import fleet from "../fleet.json" with { type: "json" };
import assert from "node:assert/strict";
import {
  chownSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { packPackage } from "./npm-package.mjs";
import { checkResources, probeCli, resourceNames } from "./cli-probe.mjs";
import {
  appendStepSummary,
  entryFromManifest,
  isolatedEnvironment,
  normalizeRepoUrl,
  present,
  publishedMetadata,
  readObject,
  readRecord,
  string,
  errorMessage,
  run,
  sha256,
  sha512Sri,
  stageSource,
  writeJson,
} from "./common.mjs";
import { prepareHost, selectDevelopmentHost } from "./hosts.mjs";

const { values } = parseArgs({
  options: {
    repo: { type: "string" },
    source: { type: "string" },
    host: { type: "string" },
    target: { type: "string" },
    output: { type: "string" },
    published: { type: "boolean", default: false },
    "runtime-only": { type: "boolean", default: false },
    help: { type: "boolean", short: "h" },
  },
});
if (values.help === true) {
  console.log(
    `Usage: node scripts/qualify.mjs --repo NAME --source PATH --host official|fork --output PATH [options]\n\nOptions:\n  --target VERSION|PATH  Official latest (default), a resolved per-run version, or a verified fork artifact\n  --runtime-only         Run check:runtime after the shared static job passed\n  --published            Also verify the existing owned npm release\n  -h, --help             Show this help\n\nExamples:\n  node scripts/qualify.mjs --repo pi-oracle --source ../extension --host official --target latest --output /tmp/evidence\n  node scripts/qualify.mjs --repo pi-oracle --source ../extension --host fork --target /tmp/fork-package --output /tmp/fork-evidence\n\nRoutine qualification resolves latest; exact versions replay recorded evidence.\nExit codes: 0 = all gates passed, 1 = invalid input or failed qualification.`,
  );
  process.exit(0);
}
assert.ok(
  present(values.repo) && present(values.source) && present(values.host) && present(values.output),
  "Required: --repo NAME --source PATH --host official|fork --output PATH [--target VERSION|FORK_ARTIFACT]",
);
assert.ok(values.host === "official" || values.host === "fork", "Host must be official or fork");
assert.ok(
  values.host !== "fork" || present(values.target),
  "Fork lane requires the built artifact directory",
);
assert.ok(
  process.platform === "linux" || (process.platform === "darwin" && process.arch === "arm64"),
  `Unsupported qualification platform: ${process.platform}/${process.arch}`,
);
const source = resolve(values.source);
const entry =
  fleet.find((item) => item.repo === values.repo) ??
  entryFromManifest(values.repo, readObject(join(source, "package.json")));
const contractTimeoutMs = entry.contractTimeoutMs?.[process.platform] ?? 600_000;
const output = resolve(values.output);
mkdirSync(output, { recursive: true });
/** @typedef {Awaited<ReturnType<typeof prepareHost>>} PreparedHost */
/** @typedef {{repo:string, flavor:string,lane:string,node:string,npm:string,platform:string,source:string,runtimeOnly:boolean,sourceDirty:boolean,target:string|undefined,contractTimeoutMs:number,checks:Record<string,unknown>,host?:PreparedHost,developmentHost?:ReturnType<typeof selectDevelopmentHost>, package?:Record<string,unknown>,published?:Record<string,unknown>, result?:"passed"|"failed",phase?:string,error?:string,secondaryErrors?:{phase:string,error:string}[],preservedRoot?:string}} QualificationReport */
/** @param {unknown} npm @param {unknown} git */
function compareResources(npm, git) {
  for (const key of ["tools", "activeTools", "commands", "providers", "themes"]) {
    assert.ok(
      isDeepStrictEqual(resourceNames(npm, key), resourceNames(git, key)),
      `npm and Git expose different ${key}`,
    );
  }
}
/** @type {QualificationReport | undefined} */
let report;
let phase = "prepare";
// Browser/Intercom fixtures use Unix sockets; Darwin's socket pathname limit is 103 bytes.
// Linux /tmp quotas can stop native builds; keep their private roots on ordinary disk.
const root = mkdtempSync(join(process.platform === "linux" ? "/var/tmp" : "/tmp", "pc-"));
try {
  // macOS temporary directories can inherit wheel; permission fixtures need the executing user's group.
  if (process.getgid && process.getuid) {
    chownSync(root, process.getuid(), process.getgid());
  }
  const env = isolatedEnvironment(root);
  // Disposable Linux runners expose a read-only npmjs tarball cache to each guest.
  if (
    process.platform === "linux" &&
    process.env.RUNNER_ENVIRONMENT === "self-hosted" &&
    present(process.env.npm_config_registry)
  ) {
    env.npm_config_registry = process.env.npm_config_registry;
  }
  report = {
    repo: values.repo,
    flavor: values.host,
    lane: process.env.PI_COMPAT_LANE_LABEL ?? values.host,
    node: process.version,
    npm: run("npm", ["--version"], { env, quiet: true }).trim(),
    platform: process.platform,
    source: run("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true }).trim(),
    runtimeOnly: values["runtime-only"],
    sourceDirty: run("git", ["status", "--porcelain"], { cwd: source, quiet: true }).trim() !== "",
    target: values.host === "fork" ? process.env.PI_COMPAT_FORK_REF : values.target,
    contractTimeoutMs,
    checks: {},
  };

  const development = join(root, "development");
  stageSource(source, development);
  const manifest = readObject(join(development, "package.json"));
  if (present(entry.npmPackage)) {
    assert.equal(
      manifest.name,
      entry.npmPackage,
      "Owned npm channel differs from the source manifest",
    );
  }
  const contract = values["runtime-only"] ? "check:runtime" : "check:compat";
  assert.ok(
    present(readRecord(manifest.scripts ?? {})[contract]),
    `Repository must supply its package-specific ${contract} contract`,
  );
  // Keep native source-lock validation without installing the old development host first.
  if (!values["runtime-only"] && existsSync(join(development, "package-lock.json"))) {
    run("npm", ["ci", "--ignore-scripts", "--dry-run"], { cwd: development, env });
  }
  phase = "host-install";
  const target = values.target ?? "latest";
  const host = await prepareHost(join(root, "host"), values.host, target, env);
  if (values.host === "fork" && present(report.target)) {
    assert.equal(readRecord(host.provenance).ref, report.target, "Unexpected fork artifact commit");
  }
  report.host = host;
  phase = "development-host-selection";
  const selected = selectDevelopmentHost(development, host, env);
  report.developmentHost = selected;
  phase = "package-contracts";
  run("npm", ["run", contract], {
    cwd: development,
    timeout: contractTimeoutMs,
    env: {
      ...env,
      PI_COMPAT_HOST: values.host,
      PI_COMPAT_EXPECTED_VERSION: host.version,
      PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
      PI_PACKAGE_DIR: selected.packageDir,
      PI_HOST_INDEX: selected.index,
      PI_HOST_CLI: selected.cli,
      PI_COMPAT_EVIDENCE_DIR: join(root, "probes", "contracts"),
    },
  });
  report.checks.contracts = "passed";

  phase = "git-consumer-install";
  const gitConsumer = join(root, "git-consumer");
  stageSource(source, gitConsumer);
  run("npm", ["install", "--omit=dev"], { cwd: gitConsumer, env });
  checkResources(gitConsumer);
  report.checks.gitInstall =
    "passed (fresh checkout, production dependencies and native lifecycle)";
  if (entry.kind === "extension") {
    phase = "git-consumer-cli";
    report.checks.gitCli = probeCli(host, gitConsumer, join(root, "probes", "git"), env);
  }

  if (present(entry.npmPackage)) {
    phase = "npm-pack";
    const packedDir = join(root, "packed");
    mkdirSync(packedDir, { recursive: true });
    const packed = packPackage(development, packedDir, env, { ignoreScripts: false });
    const stagedTarball = join(packedDir, packed.filename);
    assert.ok(
      packed.name === manifest.name,
      "Packed tarball name differs from the source manifest",
    );
    assert.ok(
      packed.version === manifest.version,
      "Packed tarball version differs from the source manifest",
    );
    assert.ok(
      sha512Sri(readFileSync(stagedTarball)) === packed.integrity,
      "Packed tarball differs from its npm pack integrity",
    );
    const tarball = join(output, packed.filename);
    copyFileSync(stagedTarball, tarball);
    report.package = {
      name: manifest.name,
      version: manifest.version,
      file: packed.filename,
      integrity: packed.integrity,
      sha256: sha256(tarball),
    };
    const consumer = join(root, "npm-consumer");
    mkdirSync(consumer);
    writeJson(join(consumer, "package.json"), {
      private: true,
      dependencies: { [entry.npmPackage]: `file:${tarball.replaceAll("\\", "/")}` },
    });
    phase = "npm-consumer-install";
    run("npm", ["install", "--omit=dev"], { cwd: consumer, env });
    const installed = join(consumer, "node_modules", entry.npmPackage);
    assert.ok(
      readObject(join(installed, "package.json")).version === manifest.version,
      "Installed version differs from the source package",
    );
    checkResources(installed);
    report.checks.npmInstall = "passed";
    if (entry.kind === "extension") {
      phase = "npm-consumer-cli";
      report.checks.npmCli = probeCli(host, installed, join(root, "probes", "npm"), env);
      compareResources(report.checks.npmCli, report.checks.gitCli);
    }
  }

  if (values.published && present(entry.npmPackage)) {
    phase = "published-npm";
    // A fresh bounded npm process cannot reuse a fetch socket left idle during the long synchronous package checks.
    const metadata = publishedMetadata(
      { ...entry, npmPackage: entry.npmPackage },
      [
        "--cache",
        join(root, "published-metadata-cache"),
        "--prefer-online",
        "--fetch-retries=1",
        "--fetch-retry-mintimeout=1000",
        "--fetch-retry-maxtimeout=1000",
        "--fetch-timeout=15000",
      ],
      { env, timeout: 40_000 },
    );
    if (metadata === null) {
      // Only a channel explicitly enrolled for its first publication can reach this branch.
      report.published = {
        name: entry.npmPackage,
        version: null,
        status: "awaiting first publication (registry 404)",
      };
      report.checks.publishedCli = "not applicable (no published release yet)";
    } else {
      assert.ok(
        normalizeRepoUrl(metadata.repository.url) === `https://github.com/fitchmultz/${entry.repo}`,
        "Published npm source identity changed",
      );
      const consumer = join(root, "published-consumer");
      mkdirSync(consumer);
      writeJson(join(consumer, "package.json"), {
        private: true,
        dependencies: { [entry.npmPackage]: metadata.version },
      });
      run("npm", ["install", "--omit=dev"], { cwd: consumer, env });
      assert.equal(
        readRecord(
          readRecord(readObject(join(consumer, "package-lock.json")).packages)[
            `node_modules/${entry.npmPackage}`
          ],
        ).integrity,
        metadata.dist.integrity,
      );
      const installed = join(consumer, "node_modules", entry.npmPackage);
      checkResources(installed);
      report.published = {
        name: entry.npmPackage,
        version: metadata.version,
        integrity: metadata.dist.integrity,
        gitHead: metadata.gitHead,
      };
      if (entry.kind === "extension") {
        report.checks.publishedCli = probeCli(
          host,
          installed,
          join(root, "probes", "published"),
          env,
        );
      }
    }
  }
  report.result = "passed";
} catch (error) {
  if (report === undefined) {
    throw error;
  }
  report.result = "failed";
  report.phase = phase;
  report.error = errorMessage(error);
  console.error(report.error);
  process.exitCode = 1;
} finally {
  finalize();
}
writeJson(join(output, "qualification.json"), report);
appendStepSummary(
  `### ${report.repo} / ${report.lane} / ${report.node}\n\n${report.result ?? "incomplete"}. Source: \`${report.source}\`. Host: \`${string(readRecord(report.host?.provenance ?? {}).ref ?? report.host?.version ?? "unresolved")}\`.\n\n${report.phase !== undefined ? `Failed phase: **${report.phase}**. ` : ""}See the qualification artifact for exact SDK/CLI hashes, installation provenance, errors and reproduction inputs.`,
);
console.log(
  `${report.repo}: ${report.result ?? "incomplete"} (${report.phase ?? "complete"}); evidence: ${output}`,
);

/** @param {string} failedPhase @param {unknown} error */
function recordFinalizationFailure(failedPhase, error) {
  const message = errorMessage(error);
  console.error(`Qualification ${failedPhase} failed for ${root}:\n${message}`);
  process.exitCode = 1;
  if (report === undefined) {
    return;
  }
  if (report.result === "failed") {
    (report.secondaryErrors ??= []).push({ phase: failedPhase, error: message });
  } else {
    report.result = "failed";
    report.phase = failedPhase;
    report.error = message;
  }
}

function finalize() {
  if (report !== undefined) {
    try {
      const probesOutput = join(output, "probes");
      rmSync(probesOutput, { recursive: true, force: true });
      if (existsSync(join(root, "probes"))) {
        cpSync(join(root, "probes"), probesOutput, { recursive: true });
      }
    } catch (error) {
      report.preservedRoot = root;
      recordFinalizationFailure("probe-copy", error);
      return;
    }
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 1000 });
  } catch (error) {
    if (report !== undefined) {
      report.preservedRoot = root;
    }
    recordFinalizationFailure("cleanup", error);
  }
}
