import { isRecord, readArray } from "./common.mjs";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual, parseArgs } from "node:util";

const help = `Usage:
  node scripts/ci.mjs scope --event pull_request|push|workflow_dispatch --base SHA --head SHA
  node scripts/ci.mjs check

scope compares immutable Git commits (the merge base for a PR), prints JSON,
and writes fleet-required=true|false, fleet-repository=all|<repos>|"", and
fleet-platforms=all|fleet-pr|linux to GITHUB_OUTPUT when set.
Manual dispatch always requires the full fleet and needs no base/head.
check requires SCOPE, HOSTS, TESTS and CONFIGURATION=success, plus an explicit
FLEET_REQUIRED=true|false and FLEET=success (or skipped only when not required, or intentionally
skipped on a main push with EVENT=push).
Both commands write their decision to GITHUB_STEP_SUMMARY when set.

Examples:
  node scripts/ci.mjs scope --event push --base "$(git rev-parse HEAD^)" --head "$(git rev-parse HEAD)"
  SCOPE=success HOSTS=success TESTS=success CONFIGURATION=success FLEET_REQUIRED=false FLEET_REPOSITORY="" FLEET=skipped node scripts/ci.mjs check

Exit codes: 0 = planned or checks passed; 1 = invalid input, Git failure or failed gate.
  -h, --help  Show this help`;

/** @param {...string} args */
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
const smokeRepo = "pi-fitch-kit";
const sharedDarwinPaths = new Set([
  "package.json",
  "package-lock.json",
  "scripts/qualify.mjs",
  "scripts/pack-fork.mjs",
  "scripts/hosts.mjs",
  "scripts/select-development-host.mjs",
  "scripts/cli-probe.mjs",
  "scripts/observer/observe.ts",
  "scripts/observer/probe-model.mjs",
  "scripts/resolve-matrix.mjs",
  "scripts/resolve-hosts.mjs",
  "scripts/common.mjs",
  "scripts/release-fetch.mjs",
  "scripts/npm-package.mjs",
  ".github/workflows/pi-compatibility.yml",
  ".github/workflows/resolve-hosts.yml",
]);
const linuxOnlyFleetPaths = new Set([
  ".github/actions/setup-linux-dns/action.yml",
  "scripts/apt-install.sh",
  "scripts/install-baseline-tools.sh",
  "scripts/setup-linux-dns.sh",
]);
const nonFleetExact = new Set([
  "AGENTS.md",
  "README.md",
  "renovate.json",
  "pi-extensions.json",
  ".gitignore",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "tsconfig.json",
  ".github/actions/npm-publish/action.yml",
  ".github/workflows/npm-release-bump.yml",
  ".github/workflows/npm-release-coverage.yml",
  ".github/workflows/npm-release-plan.yml",
  ".github/workflows/npm-release-prepare.yml",
  ".github/workflows/npm-release-qualified.yml",
  ".github/workflows/npm-release.yml",
  ".github/workflows/pi-canary.yml",
  ".github/workflows/baseline.yml",
  "scripts/check-baseline.mjs",
  "scripts/check-quality.mjs",
  "scripts/oxlint-ts-comments.mjs",
  "scripts/npm-release-core.mjs",
  "scripts/npm-release-evidence.mjs",
  "scripts/npm-version-files.mjs",
  "scripts/npm-release.mjs",
  "scripts/npm-version.mjs",
  "scripts/observer/tsconfig.json",
  "scripts/release-coverage.mjs",
  "scripts/report-canary.mjs",
]);
/** @param {string} path */
const nonFleetPath = (path) =>
  nonFleetExact.has(path) ||
  path.startsWith("docs/") ||
  path.startsWith(".github/readme/") ||
  path.startsWith("test/");
/** @param {string} path */
const ciWiringPath = (path) => path === ".github/workflows/ci.yml" || path === "scripts/ci.mjs";
/** @param {string} path */
const fullFleetPath = (path) => !nonFleetPath(path) && !ciWiringPath(path) && path !== "fleet.json";
/** @param {string} path */
const darwinFleetPath = (path) =>
  sharedDarwinPaths.has(path) || (fullFleetPath(path) && !linuxOnlyFleetPaths.has(path));

/** @param {Record<string,unknown>&{repo:string}} entry */
function compatibilityEntry({
  repo,
  kind,
  npmPackage,
  npmRelease,
  os,
  staticOs,
  nodes,
  extraPlatforms,
  darwinPaths,
  contractTimeoutMs,
}) {
  return {
    repo,
    kind,
    npmPackage,
    npmRelease,
    os,
    staticOs,
    nodes,
    extraPlatforms,
    darwinPaths,
    contractTimeoutMs,
  };
}

/** @param {string} revision */
function readFleet(revision) {
  let raw;
  try {
    raw = git("show", `${revision}:fleet.json`);
  } catch {
    return null;
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return null;
  }
  const seen = new Set();
  const entries = [];
  for (const entry of readArray(parsed)) {
    if (!isRecord(entry)) {
      return null;
    }
    if (
      typeof entry.repo !== "string" ||
      !/^[A-Za-z0-9._-]+$/.test(entry.repo) ||
      seen.has(entry.repo)
    ) {
      return null;
    }
    seen.add(entry.repo);
    entries.push(compatibilityEntry({ ...entry, repo: entry.repo }));
  }
  return entries;
}

/** @param {string} before @param {string} head */
function diffFleet(before, head) {
  const beforeFleet = readFleet(before);
  const headFleet = readFleet(head);
  if (!beforeFleet || !headFleet) {
    return "all";
  }
  const beforeMap = new Map(beforeFleet.map((entry) => [entry.repo, entry]));
  return headFleet.filter(
    (entry) => !beforeMap.has(entry.repo) || !isDeepStrictEqual(beforeMap.get(entry.repo), entry),
  );
}

/** @param {unknown} os */
const darwinRunner = (os) => typeof os === "string" && os.startsWith("macos-");

/** @param {ReturnType<typeof compatibilityEntry>} entry */
const hasDarwinLanes = ({ os, extraPlatforms }) =>
  darwinRunner(os) ||
  (Array.isArray(extraPlatforms) && readArray(extraPlatforms).some(darwinRunner));

/** @param {{event?:string,base?:string,head?:string}} values */
function scope(values) {
  if (values.event === "workflow_dispatch") {
    return {
      fleetRequired: true,
      fleetRepository: "all",
      fleetPlatforms: "all",
      reason: "Manual dispatch requires full qualification.",
      files: [],
    };
  }
  if (values.event !== "pull_request" && values.event !== "push") {
    throw new Error("Event must be pull_request, push or workflow_dispatch");
  }
  const base = verifiedRevision("base", values.base);
  const head = verifiedRevision("head", values.head);
  const before = values.event === "pull_request" ? git("merge-base", base, head).trim() : base;
  // NUL preserves unusual filenames; disabling rename detection retains deleted runtime paths.
  const files = git("diff", "--name-only", "-z", "--no-renames", before, head, "--")
    .split("\0")
    .filter(Boolean);
  const fleetDiff = files.includes("fleet.json") ? diffFleet(before, head) : [];
  const wantsDarwin =
    files.length === 0 ||
    fleetDiff === "all" ||
    fleetDiff.some(hasDarwinLanes) ||
    files.some(darwinFleetPath);
  const macPlatforms = values.event === "pull_request" ? "fleet-pr" : "all";
  const fleetPlatforms = wantsDarwin ? macPlatforms : "linux";
  return { ...changedScope(files, fleetDiff, head), fleetPlatforms };
}
/** @param {string} name @param {string|undefined} value */
function verifiedRevision(name, value) {
  if (value === undefined || !/^[a-f0-9]{40}$/.test(value)) {
    throw new Error(`${name} must be a full commit SHA`);
  }
  git("rev-parse", "--verify", `${value}^{commit}`);
  return value;
}
/** @param {string[]} files @param {ReturnType<typeof diffFleet>} fleetDiff @param {string} head */
function changedScope(files, fleetDiff, head) {
  if (files.length === 0) {
    return {
      fleetRequired: true,
      fleetRepository: "all",
      reason: "No changed paths to prove a fast-path scope.",
      files,
    };
  }
  const fullFleetPaths = files.filter(fullFleetPath);
  if (fullFleetPaths.length > 0) {
    const paths = fullFleetPaths.map((path) => JSON.stringify(path)).join(", ");
    return {
      fleetRequired: true,
      fleetRepository: "all",
      reason: `Default rule: these changed paths affect shared compatibility qualification, so the full fleet is required: ${paths}.`,
      files,
    };
  }
  return targetFleet(files, fleetDiff, head);
}
/** @param {string[]} files @param {ReturnType<typeof diffFleet>} fleetDiff @param {string} head */
function targetFleet(files, fleetDiff, head) {
  const targeted = new Set();
  const reasons = [];
  if (fleetDiff === "all") {
    return {
      fleetRequired: true,
      fleetRepository: "all",
      reason: "fleet.json could not be compared across revisions, so the full fleet is required.",
      files,
    };
  }
  for (const { repo } of fleetDiff) {
    targeted.add(`fitchmultz/${repo}`);
  }
  if (targeted.size > 0) {
    reasons.push(`fleet.json compatibility entries changed (${[...targeted].join(", ")})`);
  }
  const wiringPaths = targeted.size === 0 ? files.filter(ciWiringPath) : [];
  if (wiringPaths.length > 0) {
    const paths = wiringPaths.map((path) => JSON.stringify(path)).join(", ");
    const headFleet = readFleet(head);
    if (headFleet?.some((entry) => entry.repo === smokeRepo) !== true) {
      return {
        fleetRequired: true,
        fleetRepository: "all",
        reason: `CI wiring changed (${paths}) without a readable ${smokeRepo} smoke entry in fleet.json, so the full fleet is required.`,
        files,
      };
    }
    targeted.add(`fitchmultz/${smokeRepo}`);
    reasons.push(`CI wiring changed (${paths})`);
  }
  if (targeted.size > 0) {
    const fleetRepository = [...targeted].join(",");
    return {
      fleetRequired: true,
      fleetRepository,
      reason: `Targeted fleet qualification (${fleetRepository}): ${reasons.join("; ")}.`,
      files,
    };
  }
  return {
    fleetRequired: false,
    fleetRepository: "",
    reason: "Changed files do not affect shared Pi compatibility qualification.",
    files,
  };
}

function requiredFleet() {
  for (const name of ["SCOPE", "HOSTS", "TESTS", "CONFIGURATION"]) {
    if (process.env[name] !== "success") {
      throw new Error(`${name} must succeed (received ${JSON.stringify(process.env[name])})`);
    }
  }
  return fleetSelection();
}
function fleetSelection() {
  const required = process.env.FLEET_REQUIRED;
  if (required !== "true" && required !== "false") {
    throw new Error("FLEET_REQUIRED must be explicitly true or false");
  }
  const repository = process.env.FLEET_REPOSITORY ?? (required === "true" ? "all" : "");
  if (required === "false" && repository !== "") {
    throw new Error(
      `FLEET_REPOSITORY must be empty when FLEET_REQUIRED=false (received ${JSON.stringify(repository)})`,
    );
  }
  if (required === "true" && repository === "") {
    throw new Error(
      "FLEET_REPOSITORY must name a target repository or all when FLEET_REQUIRED=true",
    );
  }
  return { required, repository };
}
function check() {
  const { required, repository } = requiredFleet();
  const fleet = process.env.FLEET;
  // A push to main is smoke-only: its pull request already qualified the same content, and the daily canary re-qualifies.
  const pushSkip = required === "true" && process.env.EVENT === "push" && fleet === "skipped";
  const allowSkip = required === "false" || process.env.EVENT === "push";
  if (fleet !== "success" && !(allowSkip && fleet === "skipped")) {
    throw new Error(
      `Fleet must succeed${required === "false" ? " or be intentionally skipped" : ""} (received ${JSON.stringify(fleet)})`,
    );
  }
  if (pushSkip) {
    return "Automation passed. Fleet intentionally skipped on the main push; the pull request run qualified this content and the daily canary re-qualifies.";
  }
  if (fleet === "skipped") {
    return "Automation passed. Fleet intentionally skipped; this is not fleet qualification.";
  }
  return fleetPassed(repository);
}
/** @param {string} repository */
function fleetPassed(repository) {
  return repository === "all" || repository === ""
    ? "Automation passed, including full fleet qualification."
    : `Automation passed, including targeted fleet qualification (${repository}).`;
}

/** @param {ReturnType<typeof scope>} plan */
function reportScope(plan) {
  if (process.env.GITHUB_OUTPUT !== undefined && process.env.GITHUB_OUTPUT !== "") {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `fleet-required=${plan.fleetRequired}\nfleet-repository=${plan.fleetRepository}\nfleet-platforms=${plan.fleetPlatforms}\n`,
    );
  }
  console.log(JSON.stringify(plan, null, 2));
  let runnerScope = "Linux only";
  if (plan.fleetPlatforms === "fleet-pr") {
    runnerScope = "Linux and primary macOS lanes";
  } else if (plan.fleetPlatforms === "all") {
    runnerScope = "all configured platforms";
  }
  return `Fleet required: **${plan.fleetRequired}**${plan.fleetRepository !== "" ? ` (\`${plan.fleetRepository}\`; ${runnerScope})` : ""}. ${plan.reason}`;
}
function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      event: { type: "string" },
      base: { type: "string" },
      head: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help === true) {
    console.log(help);
  } else {
    if (positionals.length !== 1 || !["scope", "check"].includes(positionals[0] ?? "")) {
      throw new Error("Choose scope or check; use --help for usage");
    }
    let summary;
    if (positionals[0] === "scope") {
      summary = reportScope(scope(values));
    } else {
      if ([values.event, values.base, values.head].some((value) => value !== undefined)) {
        throw new Error("check takes no options");
      }
      summary = check();
      console.log(summary);
    }
    if (process.env.GITHUB_STEP_SUMMARY !== undefined && process.env.GITHUB_STEP_SUMMARY !== "") {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    }
  }
}
try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
