import { appendGitHubOutput, appendStepSummary } from "./github-actions.mjs";
import { FULL_SHA_PATTERN, isRecord, readMatch, REPO_SLUG_PATTERN } from "./validation.mjs";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual, parseArgs } from "node:util";

const help = `Usage:
  node scripts/ci.mjs scope --event pull_request|push|workflow_dispatch --base SHA --head SHA
  node scripts/ci.mjs check

scope compares immutable Git commits (the merge base for a PR), prints JSON,
and writes fleet-required=true|false, fleet-repository=all|<repos>|"", and
fleet-platforms=all|fleet-pr|linux to GITHUB_OUTPUT when set.
Manual dispatch always requires the full fleet and needs no base/head.
check requires SCOPE, HOSTS, TESTS, NATIVE and CONFIGURATION=success, plus an explicit
FLEET_REQUIRED=true|false. FLEET_REPOSITORY must be set: empty for false, or
all or a comma-separated list of fitchmultz/<repo> for true. Each <repo> must
contain one or more ASCII letters, digits, dots, underscores, or hyphens,
and cannot be "." or "..".
FLEET must be success, or skipped when not required or on a main push with EVENT=push.
Both commands write their decision to GITHUB_STEP_SUMMARY when set.

Examples:
  node scripts/ci.mjs scope --event push --base "$(git rev-parse HEAD^)" --head "$(git rev-parse HEAD)"
  SCOPE=success HOSTS=success TESTS=success NATIVE=success CONFIGURATION=success FLEET_REQUIRED=false FLEET_REPOSITORY="" FLEET=skipped node scripts/ci.mjs check

Exit codes: 0 = planned or checks passed; 1 = invalid input, Git failure or failed gate.
  -h, --help  Show this help`;

/** @param {...string} args */
const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
const smokeRepo = "pi-fitch-kit";
/** @type {ReadonlySet<string>} */
export const linuxOnlyFleetPaths = new Set([
  ".github/actions/setup-linux-dns/action.yml",
  "scripts/apt-install.sh",
  "scripts/apt_wait_locks.py",
  "scripts/install-baseline-tools.sh",
  "scripts/setup-linux-dns.sh",
]);
/** @type {ReadonlySet<string>} */
export const nonFleetExact = new Set([
  "AGENTS.md",
  "README.md",
  "renovate.json",
  "pi-extensions.json",
  ".fitchhub/standards-record.json",
  ".gitattributes",
  ".gitignore",
  ".ignore",
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "ruff.toml",
  "tsconfig.json",
  "ty.toml",
  ".github/actionlint.yaml",
  ".github/actions/npm-publish/action.yml",
  ".github/workflows/macos-run.yml",
  ".github/workflows/macos-worker.yml",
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
  "scripts/http-link.mjs",
  "scripts/macos-capacity.mjs",
  "scripts/oxlint-ts-comments.mjs",
  "scripts/npm-registry-visibility.mjs",
  "scripts/npm-release-core.mjs",
  "scripts/npm-release-evidence.mjs",
  "scripts/npm-version-files.mjs",
  "scripts/npm-release.mjs",
  "scripts/npm-version.mjs",
  "scripts/observer/tsconfig.json",
  "scripts/quality-compiler-sandbox.mjs",
  "scripts/release-coverage.mjs",
  "scripts/report-canary.mjs",
  "scripts/resolve-node-version.mjs",
  "scripts/update-automation.mjs",
  "scripts/workflow-architecture.mjs",
  "scripts/workflow-pins.mjs",
  "tools/check-size.sh",
  "tools/check-waivers.mjs",
]);
/** @param {string} path */
export const nonFleetPath = (path) =>
  nonFleetExact.has(path) ||
  path.startsWith("docs/") ||
  path.startsWith(".github/readme/") ||
  path.startsWith("test/");
/** @param {string} path */
export const ciWiringPath = (path) =>
  path === ".github/workflows/ci.yml" || path === "scripts/ci.mjs";
/** @param {string} path */
export const fullFleetPath = (path) =>
  !nonFleetPath(path) && !ciWiringPath(path) && path !== "fleet.json";
/** @param {string} path */
const darwinFleetPath = (path) => fullFleetPath(path) && !linuxOnlyFleetPaths.has(path);

/** @param {Record<string,unknown>&{repo:string}} entry */
function compatibilityEntry(entry) {
  const copy = { ...entry };
  delete copy["releaseQualification"];
  return copy;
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
  for (const entry of parsed) {
    if (!isRecord(entry)) {
      return null;
    }
    if (
      typeof entry["repo"] !== "string" ||
      !REPO_SLUG_PATTERN.test(entry["repo"]) ||
      seen.has(entry["repo"])
    ) {
      return null;
    }
    seen.add(entry["repo"]);
    entries.push(compatibilityEntry({ ...entry, repo: entry["repo"] }));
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
  darwinRunner(os) || (Array.isArray(extraPlatforms) && extraPlatforms.some(darwinRunner));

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
  const darwinEntryChanged = fleetDiff !== "all" && fleetDiff.some(hasDarwinLanes);
  const { wantsDarwin: missingSmokeFallback, ...plan } = changedScope(files, fleetDiff, head);
  const wantsDarwin =
    missingSmokeFallback === true ||
    darwinEntryChanged ||
    files.length === 0 ||
    fleetDiff === "all" ||
    files.some(darwinFleetPath);
  const macPlatforms = values.event === "pull_request" && !darwinEntryChanged ? "fleet-pr" : "all";
  const fleetPlatforms = wantsDarwin ? macPlatforms : "linux";
  return { ...plan, fleetPlatforms };
}
/** @param {string} name @param {string|undefined} value */
function verifiedRevision(name, value) {
  const revision = readMatch(value, FULL_SHA_PATTERN, `${name} must be a full commit SHA`);
  git("rev-parse", "--verify", `${revision}^{commit}`);
  return revision;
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
        wantsDarwin: true,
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
  for (const name of ["SCOPE", "HOSTS", "TESTS", "NATIVE", "CONFIGURATION"]) {
    if (process.env[name] !== "success") {
      throw new Error(`${name} must succeed (received ${JSON.stringify(process.env[name])})`);
    }
  }
  return fleetSelection();
}
function fleetSelection() {
  const required = process.env["FLEET_REQUIRED"];
  if (required !== "true" && required !== "false") {
    throw new Error("FLEET_REQUIRED must be explicitly true or false");
  }
  const repository = process.env["FLEET_REPOSITORY"];
  if (repository === undefined) {
    throw new Error("FLEET_REPOSITORY must be set");
  }
  if (required === "false" && repository !== "") {
    throw new Error(
      `FLEET_REPOSITORY must be empty when FLEET_REQUIRED=false (received ${JSON.stringify(repository)})`,
    );
  }
  if (
    required === "true" &&
    repository !== "all" &&
    !repository
      .split(",")
      .every(
        (name) =>
          name.startsWith("fitchmultz/") &&
          REPO_SLUG_PATTERN.test(name.slice("fitchmultz/".length)),
      )
  ) {
    throw new Error(
      `FLEET_REPOSITORY must be all or a comma-separated list of fitchmultz/<repo> when FLEET_REQUIRED=true (received ${JSON.stringify(repository)})`,
    );
  }
  return { required, repository };
}
function check() {
  const { required, repository } = requiredFleet();
  const fleet = process.env["FLEET"];
  // A push to main is smoke-only: its pull request already qualified the same content, and the daily canary re-qualifies.
  const pushSkip = required === "true" && process.env["EVENT"] === "push" && fleet === "skipped";
  const allowSkip = required === "false" || process.env["EVENT"] === "push";
  if (fleet !== "success" && !(allowSkip && fleet === "skipped")) {
    throw new Error(
      `Fleet must succeed${allowSkip ? " or be intentionally skipped" : ""} (received ${JSON.stringify(fleet)})`,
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
  if (repository === "") {
    return "Automation passed. No fleet qualification was required.";
  }
  return repository === "all"
    ? "Automation passed, including full fleet qualification."
    : `Automation passed, including targeted fleet qualification (${repository}).`;
}

/** @param {ReturnType<typeof scope>} plan */
function reportScope(plan) {
  appendGitHubOutput({
    "fleet-required": plan.fleetRequired,
    "fleet-repository": plan.fleetRepository,
    "fleet-platforms": plan.fleetPlatforms,
  });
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
    appendStepSummary(summary);
  }
}
if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
