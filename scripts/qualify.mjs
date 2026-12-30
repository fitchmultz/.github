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
import { constants as osConstants } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { packPackage } from "./npm-package.mjs";
import { checkResources, probeCli, resourceNames } from "./cli-probe.mjs";
import { entryFromManifest } from "./fleet.mjs";
import { appendStepSummary } from "./github-actions.mjs";
import { readObject, sha256, sha512Sri, writeJson } from "./json-io.mjs";
import { normalizeRepoUrl, publishedMetadata } from "./npm-registry.mjs";
import { runAsync } from "./process.mjs";
import { errorMessage, present, readRecord, string } from "./validation.mjs";
import { isolatedEnvironment, stageSource } from "./workspace.mjs";
import { prepareHost, selectDevelopmentHost } from "./hosts.mjs";

/** @typedef {Awaited<ReturnType<typeof prepareHost>>} PreparedHost */
/** @typedef {{repo:string, flavor:string,lane:string,node:string,npm:string,platform:string,source:string,runtimeOnly:boolean,sourceDirty:boolean,target:string|undefined,contractTimeoutMs:number,checks:Record<string,unknown>,host?:PreparedHost,developmentHost?:Awaited<ReturnType<typeof selectDevelopmentHost>>, package?:Record<string,unknown>,published?:Record<string,unknown>, result?:"passed"|"failed",phase?:string,error?:string,secondaryErrors?:{phase:string,error:string}[],preservedRoot?:string}} QualificationReport */
/** @param {unknown} npm @param {unknown} git */
function compareResources(npm, git) {
  for (const key of ["tools", "activeTools", "commands", "providers", "themes"]) {
    assert.ok(
      isDeepStrictEqual(resourceNames(npm, key), resourceNames(git, key)),
      `npm and Git expose different ${key}`,
    );
  }
}

/** @returns {{repo: string, flavor: "official" | "fork", source: string, output: string, platform: "linux" | "darwin", target: string | undefined, published: boolean, runtimeOnly: boolean} | undefined} */
function qualificationOptions() {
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
    return;
  }
  assert.ok(
    present(values.repo) &&
      present(values.source) &&
      present(values.host) &&
      present(values.output),
    "Required: --repo NAME --source PATH --host official|fork --output PATH [--target VERSION|FORK_ARTIFACT]",
  );
  assert.ok(values.host === "official" || values.host === "fork", "Host must be official or fork");
  assert.ok(
    values.host !== "fork" || present(values.target),
    "Fork lane requires the built artifact directory",
  );
  const { platform, arch } = process;
  assert.ok(
    platform === "linux" || (platform === "darwin" && arch === "arm64"),
    `Unsupported qualification platform: ${platform}/${arch}`,
  );
  return {
    repo: values.repo,
    flavor: values.host,
    source: values.source,
    output: values.output,
    platform,
    target: values.target,
    published: values.published,
    runtimeOnly: values["runtime-only"],
  };
}

/** @param {string} root */
function qualificationEnvironment(root) {
  // macOS temporary directories can inherit wheel; permission fixtures need the executing user's group.
  if (process.getgid && process.getuid) {
    chownSync(root, process.getuid(), process.getgid());
  }
  const env = isolatedEnvironment(root);
  // Disposable Linux runners expose a read-only npmjs tarball cache to each guest.
  if (
    process.platform === "linux" &&
    process.env["RUNNER_ENVIRONMENT"] === "self-hosted" &&
    present(process.env["npm_config_registry"])
  ) {
    env["npm_config_registry"] = process.env["npm_config_registry"];
  }
  return env;
}

async function main() {
  const options = qualificationOptions();
  if (options === undefined) {
    return;
  }
  const {
    repo,
    flavor,
    source: sourcePath,
    output: outputPath,
    target,
    published,
    platform,
    runtimeOnly,
  } = options;
  const source = resolve(sourcePath);
  const entry =
    fleet.find((item) => item.repo === repo) ??
    entryFromManifest(repo, readObject(join(source, "package.json")));
  const contractTimeoutMs = entry.contractTimeoutMs?.[platform] ?? 600_000;
  const output = resolve(outputPath);
  mkdirSync(output, { recursive: true });
  /** @type {QualificationReport | undefined} */
  let evidence;
  let phase = "prepare";
  // Browser/Intercom fixtures use Unix sockets; Darwin's socket pathname limit is 103 bytes.
  // Linux /tmp quotas can stop native builds; keep their private roots on ordinary disk.
  const root = mkdtempSync(join(platform === "linux" ? "/var/tmp" : "/tmp", "pc-"));
  const controller = new AbortController();
  const { signal } = controller;
  /** @param {"SIGINT" | "SIGTERM"} name */
  const interrupt = (name) => {
    if (!signal.aborted) {
      process.exitCode = 128 + osConstants.signals[name];
      controller.abort();
    }
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const env = qualificationEnvironment(root);
    evidence = {
      repo,
      flavor,
      lane: process.env["PI_COMPAT_LANE_LABEL"] ?? flavor,
      node: process.version,
      npm: (await runAsync("npm", ["--version"], { env, quiet: true, signal })).trim(),
      platform,
      source: (
        await runAsync("git", ["rev-parse", "HEAD"], { cwd: source, quiet: true, signal })
      ).trim(),
      runtimeOnly,
      sourceDirty:
        (
          await runAsync("git", ["status", "--porcelain"], { cwd: source, quiet: true, signal })
        ).trim() !== "",
      target: flavor === "fork" ? process.env["PI_COMPAT_FORK_REF"] : target,
      contractTimeoutMs,
      checks: {},
    };

    await runChecks(evidence, env);
    evidence.result = "passed";
  } catch (error) {
    if (signal.aborted) {
      return;
    }
    if (evidence === undefined) {
      throw error;
    }
    evidence.result = "failed";
    evidence.phase = phase;
    evidence.error = errorMessage(error);
    console.error(evidence.error);
    process.exitCode = 1;
  } finally {
    try {
      // Deliver any pending signal after the last synchronous probe before writing evidence.
      await setImmediate();
      finalize();
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
  if (signal.aborted) {
    return;
  }
  writeReport(output, evidence);

  /** @param {QualificationReport} report @param {NodeJS.ProcessEnv} env */
  async function runChecks(report, env) {
    const development = join(root, "development");
    stageSource(source, development);
    const manifest = readObject(join(development, "package.json"));
    if (present(entry.npmPackage)) {
      assert.equal(
        manifest["name"],
        entry.npmPackage,
        "Owned npm channel differs from the source manifest",
      );
    }
    const contract = runtimeOnly ? "check:runtime" : "check:compat";
    assert.ok(
      present(readRecord(manifest["scripts"] ?? {})[contract]),
      `Repository must supply its package-specific ${contract} contract`,
    );
    // Keep native source-lock validation without installing the old development host first.
    if (!runtimeOnly && existsSync(join(development, "package-lock.json"))) {
      await runAsync("npm", ["ci", "--ignore-scripts", "--dry-run"], {
        cwd: development,
        env,
        signal,
      });
    }
    phase = "host-install";
    const host = await prepareHost(join(root, "host"), flavor, target ?? "latest", env, {
      cachePath: process.env["PI_OFFICIAL_INSTALLER_CACHE"],
      cacheSha256: process.env["PI_OFFICIAL_INSTALLER_SHA256"],
      signal,
    });
    if (flavor === "fork" && present(report.target)) {
      assert.equal(
        readRecord(host.provenance)["ref"],
        report.target,
        "Unexpected fork artifact commit",
      );
    }
    report.host = host;
    phase = "development-host-selection";
    const selected = await selectDevelopmentHost(development, host, env, { signal });
    report.developmentHost = selected;
    phase = "package-contracts";
    await runAsync("npm", ["run", contract], {
      cwd: development,
      signal,
      timeout: contractTimeoutMs,
      env: {
        ...env,
        PI_COMPAT_HOST: flavor,
        PI_COMPAT_EXPECTED_VERSION: host.version,
        PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
        PI_PACKAGE_DIR: selected.packageDir,
        PI_HOST_INDEX: selected.index,
        PI_HOST_CLI: selected.cli,
        PI_COMPAT_EVIDENCE_DIR: join(root, "probes", "contracts"),
      },
    });
    report.checks["contracts"] = "passed";

    phase = "git-consumer-install";
    const gitConsumer = join(root, "git-consumer");
    stageSource(source, gitConsumer);
    await runAsync("npm", ["install", "--omit=dev"], { cwd: gitConsumer, env, signal });
    checkResources(gitConsumer);
    report.checks["gitInstall"] =
      "passed (fresh checkout, production dependencies and native lifecycle)";
    if (entry.kind === "extension") {
      phase = "git-consumer-cli";
      report.checks["gitCli"] = probeCli(host, gitConsumer, join(root, "probes", "git"), env);
    }

    if (present(entry.npmPackage)) {
      await checkPackedConsumer(entry.npmPackage);
      if (published) {
        await checkPublishedConsumer(entry.npmPackage);
      }
    }

    /** @param {string} npmPackage */
    async function checkPackedConsumer(npmPackage) {
      phase = "npm-pack";
      await runAsync("npm", ["run", "build", "--if-present"], { cwd: development, env, signal });
      const packedDir = join(root, "packed");
      mkdirSync(packedDir, { recursive: true });
      const packed = packPackage(development, packedDir, env);
      const stagedTarball = join(packedDir, packed.filename);
      assert.ok(
        packed.name === manifest["name"],
        "Packed tarball name differs from the source manifest",
      );
      assert.ok(
        packed.version === manifest["version"],
        "Packed tarball version differs from the source manifest",
      );
      assert.ok(
        sha512Sri(readFileSync(stagedTarball)) === packed.integrity,
        "Packed tarball differs from its npm pack integrity",
      );
      const tarball = join(output, packed.filename);
      copyFileSync(stagedTarball, tarball);
      report.package = {
        name: manifest["name"],
        version: manifest["version"],
        file: packed.filename,
        integrity: packed.integrity,
        sha256: sha256(tarball),
      };
      const consumer = join(root, "npm-consumer");
      mkdirSync(consumer);
      writeJson(join(consumer, "package.json"), {
        private: true,
        dependencies: { [npmPackage]: `file:${tarball.replaceAll("\\", "/")}` },
      });
      phase = "npm-consumer-install";
      await runAsync("npm", ["install", "--omit=dev"], { cwd: consumer, env, signal });
      const installed = join(consumer, "node_modules", npmPackage);
      assert.ok(
        readObject(join(installed, "package.json"))["version"] === manifest["version"],
        "Installed version differs from the source package",
      );
      checkResources(installed);
      report.checks["npmInstall"] = "passed";
      if (entry.kind === "extension") {
        phase = "npm-consumer-cli";
        report.checks["npmCli"] = probeCli(host, installed, join(root, "probes", "npm"), env);
        compareResources(report.checks["npmCli"], report.checks["gitCli"]);
      }
    }

    /** @param {string} npmPackage */
    async function checkPublishedConsumer(npmPackage) {
      phase = "published-npm";
      // A fresh bounded npm process cannot reuse a fetch socket left idle during the long synchronous package checks.
      const metadata = publishedMetadata(
        { ...entry, npmPackage },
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
      assert.ok(
        normalizeRepoUrl(metadata.repository.url) === `https://github.com/fitchmultz/${entry.repo}`,
        "Published npm source identity changed",
      );
      const consumer = join(root, "published-consumer");
      mkdirSync(consumer);
      writeJson(join(consumer, "package.json"), {
        private: true,
        dependencies: { [npmPackage]: metadata.version },
      });
      await runAsync("npm", ["install", "--omit=dev"], { cwd: consumer, env, signal });
      assert.equal(
        readRecord(
          readRecord(readObject(join(consumer, "package-lock.json"))["packages"])[
            `node_modules/${npmPackage}`
          ],
        )["integrity"],
        metadata.dist.integrity,
      );
      const installed = join(consumer, "node_modules", npmPackage);
      checkResources(installed);
      report.published = {
        name: npmPackage,
        version: metadata.version,
        integrity: metadata.dist.integrity,
        gitHead: metadata["gitHead"],
      };
      if (entry.kind === "extension") {
        report.checks["publishedCli"] = probeCli(
          host,
          installed,
          join(root, "probes", "published"),
          env,
        );
      }
    }
  }

  /** @param {string} failedPhase @param {unknown} error */
  function recordFinalizationFailure(failedPhase, error) {
    const message = errorMessage(error);
    console.error(`Qualification ${failedPhase} failed for ${root}:\n${message}`);
    if (!signal.aborted) {
      process.exitCode = 1;
    }
    if (evidence === undefined) {
      return;
    }
    if (evidence.result === "failed") {
      (evidence.secondaryErrors ??= []).push({ phase: failedPhase, error: message });
    } else {
      evidence.result = "failed";
      evidence.phase = failedPhase;
      evidence.error = message;
    }
  }

  function finalize() {
    if (!signal.aborted && evidence !== undefined) {
      try {
        const probesOutput = join(output, "probes");
        rmSync(probesOutput, { recursive: true, force: true });
        if (existsSync(join(root, "probes"))) {
          cpSync(join(root, "probes"), probesOutput, { recursive: true });
        }
      } catch (error) {
        evidence.preservedRoot = root;
        recordFinalizationFailure("probe-copy", error);
        return;
      }
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 1000 });
    } catch (error) {
      if (evidence !== undefined) {
        evidence.preservedRoot = root;
      }
      recordFinalizationFailure("cleanup", error);
    }
  }
}

/** @param {string} output @param {QualificationReport} report */
function writeReport(output, report) {
  writeJson(join(output, "qualification.json"), report);
  appendStepSummary(
    `### ${report.repo} / ${report.lane} / ${report.node}\n\n${report.result ?? "incomplete"}. Source: \`${report.source}\`. Host: \`${string(readRecord(report.host?.provenance ?? {})["ref"] ?? report.host?.version ?? "unresolved")}\`.\n\n${report.phase !== undefined ? `Failed phase: **${report.phase}**. ` : ""}See the qualification artifact for exact SDK/CLI hashes, installation provenance, errors and reproduction inputs.`,
  );
  console.log(
    `${report.repo}: ${report.result ?? "incomplete"} (${report.phase ?? "complete"}); evidence: ${output}`,
  );
}

try {
  await main();
} catch (error) {
  console.error(String(error));
  process.exitCode = 1;
}
