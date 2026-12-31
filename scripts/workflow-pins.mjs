import { posix } from "node:path";
import { FULL_SHA_PATTERN, isRecord, readRecord, records, SHA256_PATTERN } from "./validation.mjs";

export const workflowFilePattern = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const actionFilePattern = /(?:^|\/)action\.ya?ml$/;

const firstPartyWorkflow =
  /^fitchmultz\/\.github\/\.github\/workflows\/([^/@\s]+\.ya?ml)(?:@([\s\S]*))?$/i;
const firstPartyUse = /^fitchmultz\/\.github(?:\/[^@\s]+)?(?:@([\s\S]*))?$/i;
const releaseWorkflowName = /^npm-release(?:-[^/@\s]+)?\.ya?ml$/i;
const noOverrideWorkflows = new Set([
  "npm-release-plan.yml",
  "npm-release-plan.yaml",
  "npm-release-bump.yml",
  "npm-release-bump.yaml",
]);
const baselineWorkflows = new Set(["baseline.yml", "baseline.yaml"]);
const checkoutAction = /^actions\/checkout@/i;
const workflowRepoExpr = /^\$\{\{\s*job\.workflow_repository\s*\}\}$/;
const automationRefExpr =
  /^\$\{\{\s*(?:needs\.([A-Za-z_][A-Za-z0-9_-]*)\.outputs\.automation-ref|inputs\.automation-ref|job\.workflow_sha)\s*\}\}$/;

/**
 * @typedef {{
 *   file: string,
 *   location: string,
 *   yamlPath: readonly (string | number)[],
 *   raw: string,
 *   ref: string,
 *   pinnedSha: string | null,
 * }} ReleaseAutomationRef
 */

/** @param {Record<string, unknown>} workflow @param {Record<string, unknown>} job */
function effectivePermissions(workflow, job) {
  if (Object.hasOwn(job, "permissions")) {
    return job["permissions"];
  }
  return Object.hasOwn(workflow, "permissions") ? workflow["permissions"] : undefined;
}

/** @param {unknown} permissions */
function isReadOnlyOrEmpty(permissions) {
  if (permissions === "read-all") {
    return true;
  }
  if (!isRecord(permissions)) {
    return false;
  }
  return Object.entries(permissions).every(
    ([scope, level]) => level === "none" || (level === "read" && scope !== "id-token"),
  );
}

/** @param {Record<string, unknown>} job */
function hasNoSecrets(job) {
  if (!Object.hasOwn(job, "secrets") || job["secrets"] === undefined) {
    return true;
  }
  return isRecord(job["secrets"]) && Object.keys(job["secrets"]).length === 0;
}

/** @param {unknown} value */
const isFirstPartyRepo = (value) =>
  typeof value === "string" && value.trim().toLowerCase() === "fitchmultz/.github";

/** @param {string} file @param {string} location @param {readonly (string | number)[]} yamlPath @param {string} raw @param {string} ref @returns {ReleaseAutomationRef} */
const makeRef = (file, location, yamlPath, raw, ref) => ({
  file,
  location,
  yamlPath,
  raw,
  ref,
  pinnedSha: FULL_SHA_PATTERN.test(ref) ? ref : null,
});

/** @param {unknown} image @param {string} loc */
function requireDigest(image, loc) {
  const digest =
    typeof image === "string" ? /^[^\s@]+@sha256:([0-9a-f]+)$/.exec(image)?.[1] : undefined;
  if (digest === undefined || !SHA256_PATTERN.test(digest)) {
    throw new Error(`${loc}: container image must be pinned to a full @sha256 digest`);
  }
}

/** @param {unknown} uses @param {string} loc */
function requirePin(uses, loc) {
  if (typeof uses === "string") {
    if (uses.startsWith("./")) {
      return;
    }
    if (uses.startsWith("docker://")) {
      requireDigest(uses.slice("docker://".length), loc);
      return;
    }
    const commit = /^[^\s@]+@([0-9a-f]+)$/.exec(uses)?.[1];
    if (commit !== undefined && FULL_SHA_PATTERN.test(commit)) {
      return;
    }
  }
  throw new Error(
    `${loc}: action or reusable workflow must be pinned to a full 40-character commit SHA`,
  );
}

// Actions input names are case-insensitive. Keep the source key for YAML range edits.
/** @param {unknown} inputs @param {string} name */
function actionInput(inputs, name) {
  if (!isRecord(inputs)) {
    return null;
  }
  const key = Object.keys(inputs).find((candidate) => candidate.toLowerCase() === name);
  return key === undefined ? null : { key, value: inputs[key] };
}

/** @param {unknown} triggers */
function requiredAutomationInput(triggers) {
  if (!isRecord(triggers) || Object.keys(triggers).length !== 1) {
    return false;
  }
  const call = triggers["workflow_call"];
  const inputs = isRecord(call) ? call["inputs"] : undefined;
  const input = actionInput(inputs, "automation-ref")?.value;
  return isRecord(input) && input["required"] === true && !Object.hasOwn(input, "default");
}

/** @param {unknown} repo @param {unknown} ref @param {unknown} triggers */
function resolvedCheckout(repo, ref, triggers) {
  if (typeof ref !== "string") {
    return false;
  }
  if (!automationRefExpr.test(ref.trim())) {
    return FULL_SHA_PATTERN.test(ref);
  }
  if (ref.includes("job.workflow_sha")) {
    return !isFirstPartyRepo(repo);
  }
  return !ref.includes("inputs.automation-ref") || requiredAutomationInput(triggers);
}

/** @param {Record<string, unknown>} step @param {string} loc @param {unknown} triggers */
function checkAutomationCheckout(step, loc, triggers) {
  const uses = step["uses"];
  if (typeof uses !== "string" || !checkoutAction.test(uses)) {
    return;
  }
  const repo = actionInput(step["with"], "repository")?.value;
  if (
    !isFirstPartyRepo(repo) &&
    !(typeof repo === "string" && workflowRepoExpr.test(repo.trim()))
  ) {
    return;
  }
  if (!resolvedCheckout(repo, actionInput(step["with"], "ref")?.value, triggers)) {
    throw new Error(
      `${loc} with.ref: pin a full 40-character commit SHA or use the resolved automation output or required workflow input`,
    );
  }
}

/** @param {unknown} steps @param {string} loc @param {unknown} [triggers] */
function checkStepPins(steps, loc, triggers) {
  for (const [index, step] of records(steps).entries()) {
    const stepLoc = `${loc} step ${index + 1}`;
    if ("uses" in step) {
      requirePin(step["uses"], `${stepLoc} uses`);
      checkAutomationCheckout(step, stepLoc, triggers);
    }
  }
}

/** @param {Record<string, unknown>} job @param {string} loc */
function checkJobContainers(job, loc) {
  if ("container" in job) {
    const container = job["container"];
    requireDigest(isRecord(container) ? container["image"] : container, `${loc} container`);
  }
  if ("services" in job) {
    const services = readRecord(job["services"], `${loc}: expected a services mapping`);
    for (const [name, service] of Object.entries(services)) {
      requireDigest(isRecord(service) ? service["image"] : service, `${loc} service ${name}`);
    }
  }
}

/** @param {Record<string, unknown>} job @param {string | null} workflowName @param {string} loc */
function checkAutomationRefInput(job, workflowName, loc) {
  const input = actionInput(job["with"], "automation-ref");
  if (input === null) {
    return;
  }
  if (workflowName !== null && noOverrideWorkflows.has(workflowName.toLowerCase())) {
    throw new Error(
      `${loc} with.automation-ref: do not override automation-ref on ${workflowName}`,
    );
  }
  const { value } = input;
  if (value === "") {
    return;
  }
  if (
    typeof value !== "string" ||
    (!FULL_SHA_PATTERN.test(value) && !automationRefExpr.test(value.trim()))
  ) {
    throw new Error(
      `${loc} with.automation-ref: automation-ref must be a full 40-character commit SHA or an allowed automation-ref expression`,
    );
  }
}

/** @param {Record<string, unknown>} workflow @param {Record<string, unknown>} job @param {RegExpExecArray} match @param {string} loc */
function checkFirstPartyWorkflowCall(workflow, job, match, loc) {
  const name = match[1] ?? "";
  const ref = match[2] ?? "";
  const isRelease = releaseWorkflowName.test(name);
  if (!FULL_SHA_PATTERN.test(ref)) {
    if (ref === "main" && !isRelease) {
      if (!isReadOnlyOrEmpty(effectivePermissions(workflow, job)) || !hasNoSecrets(job)) {
        throw new Error(
          `${loc} uses: first-party workflow at @main requires explicit read-only or empty effective permissions and no secrets; otherwise pin a full 40-character commit SHA`,
        );
      }
    } else {
      const label = isRelease
        ? "release-related fitchmultz/.github workflow"
        : "action or reusable workflow";
      throw new Error(`${loc} uses: ${label} must be pinned to a full 40-character commit SHA`);
    }
  }
  checkAutomationRefInput(job, name, loc);
}

/** @param {string} file @param {Record<string, unknown>} workflow */
function checkSingleWorkflow(file, workflow) {
  const jobs = readRecord(workflow["jobs"], `${file}: missing jobs`);
  for (const [id, raw] of Object.entries(jobs)) {
    const loc = `${file}: ${id}`;
    const job = readRecord(raw, `${loc}: expected a job mapping`);
    const uses = job["uses"];
    const match = typeof uses === "string" ? firstPartyWorkflow.exec(uses) : null;
    if (match !== null) {
      checkFirstPartyWorkflowCall(workflow, job, match, loc);
    } else if ("uses" in job) {
      requirePin(uses, `${loc} uses`);
      if (typeof uses === "string" && uses.startsWith("./")) {
        checkAutomationRefInput(job, null, loc);
      }
    }
    checkStepPins(job["steps"] ?? [], loc, workflow["on"]);
    checkJobContainers(job, loc);
  }
}

/** @param {string} file @param {readonly (string | number)[]} basePath @param {string} baseLoc @param {unknown} rawSteps @param {ReleaseAutomationRef[]} refs */
function collectStepRefs(file, basePath, baseLoc, rawSteps, refs) {
  if (!Array.isArray(rawSteps)) {
    return;
  }
  for (const [index, step] of rawSteps.entries()) {
    if (!isRecord(step) || typeof step["uses"] !== "string") {
      continue;
    }
    const uses = step["uses"];
    const stepLoc = `${baseLoc} step ${index + 1}`;
    const firstParty = firstPartyUse.exec(uses);
    if (firstParty !== null) {
      refs.push(
        makeRef(file, `${stepLoc} uses`, [...basePath, index, "uses"], uses, firstParty[1] ?? ""),
      );
    }
    if (
      checkoutAction.test(uses) &&
      isFirstPartyRepo(actionInput(step["with"], "repository")?.value)
    ) {
      const input = actionInput(step["with"], "ref");
      const ref = typeof input?.value === "string" ? input.value : "";
      if (!automationRefExpr.test(ref.trim())) {
        refs.push(
          makeRef(
            file,
            `${stepLoc} with.ref`,
            [...basePath, index, "with", input?.key ?? "ref"],
            ref,
            ref,
          ),
        );
      }
    }
  }
}

/** @param {string} file @param {string} id @param {Record<string, unknown>} job @param {ReleaseAutomationRef[]} refs */
function collectJobRefs(file, id, job, refs) {
  let hasRelease = false;
  const loc = `${file}: ${id}`;
  const uses = job["uses"];
  if (typeof uses === "string") {
    const match = firstPartyWorkflow.exec(uses);
    if (match !== null) {
      const name = match[1] ?? "";
      hasRelease = releaseWorkflowName.test(name);
      if (!baselineWorkflows.has(name.toLowerCase())) {
        refs.push(makeRef(file, `${loc} uses`, ["jobs", id, "uses"], uses, match[2] ?? ""));
      }
    }
    if (match !== null || uses.startsWith("./")) {
      const input = actionInput(job["with"], "automation-ref");
      if (
        typeof input?.value === "string" &&
        input.value !== "" &&
        !automationRefExpr.test(input.value.trim())
      ) {
        refs.push(
          makeRef(
            file,
            `${loc} with.automation-ref`,
            ["jobs", id, "with", input.key],
            input.value,
            input.value,
          ),
        );
      }
    }
  }
  collectStepRefs(file, ["jobs", id, "steps"], loc, job["steps"], refs);
  return hasRelease;
}

/** @param {Record<string, unknown>} jobs */
function automationSources(jobs) {
  /** @type {string[]} */
  const trusted = [];
  /** @type {string[]} */
  const declared = [];
  for (const [id, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      continue;
    }
    if (actionInput(job["outputs"], "automation-ref") !== null) {
      declared.push(id);
    }
    if (typeof job["uses"] === "string") {
      const name = firstPartyWorkflow.exec(job["uses"])?.[1];
      if (name !== undefined && /^(?:npm-release-plan|resolve-hosts)\.ya?ml$/.test(name)) {
        trusted.push(id);
      }
    }
  }
  return { trusted, declared };
}

/** @param {unknown} steps */
function* checkoutInputs(steps) {
  for (const step of records(steps ?? [])) {
    if (typeof step["uses"] === "string" && checkoutAction.test(step["uses"])) {
      yield step["with"];
    }
  }
}

/** @param {Record<string, unknown>} job @param {ReturnType<typeof automationSources>} sources @param {boolean} called @param {string} loc */
function checkTransfer(job, sources, called, loc) {
  const needs = job["needs"];
  const deps = Array.isArray(needs) ? needs : [needs];
  const suppliers = sources.trusted.filter((id) => deps.includes(id));
  // Local outputs identify a consumer, but only the shared workflows can supply a revision.
  const linked = called || suppliers.length > 0 || sources.declared.some((id) => deps.includes(id));
  /** @param {unknown} ref */
  function checkOutput(ref) {
    const source = typeof ref === "string" ? automationRefExpr.exec(ref.trim())?.[1] : undefined;
    if (source !== undefined && !suppliers.includes(source)) {
      throw new Error(
        `${loc}: automation-ref must come from a direct dependency on the plan or host resolver`,
      );
    }
  }
  const uses = job["uses"];
  if (typeof uses === "string" && (uses.startsWith("./") || firstPartyWorkflow.test(uses))) {
    checkOutput(actionInput(job["with"], "automation-ref")?.value);
  }
  for (const inputs of checkoutInputs(job["steps"])) {
    if (isFirstPartyRepo(actionInput(inputs, "repository")?.value)) {
      checkOutput(actionInput(inputs, "ref")?.value);
    } else if (isAutomationCheckout(inputs, linked)) {
      throw new Error(
        `${loc}: the automation checkout must specify repository: fitchmultz/.github`,
      );
    }
  }
}

/** @param {unknown} inputs @param {boolean} linked */
function isAutomationCheckout(inputs, linked) {
  const path = actionInput(inputs, "path")?.value;
  if (
    typeof path !== "string" ||
    posix.normalize(path.trim()).replace(/\/$/, "") !== "automation"
  ) {
    return false;
  }
  const ref = actionInput(inputs, "ref")?.value;
  return (
    linked ||
    (typeof ref === "string" &&
      ref.includes("${{") &&
      /(?<![\w-])automation-ref(?![\w-])/i.test(ref))
  );
}

// Literal pins are aligned by the collector; expressions must name the output checked above.
/** @param {Record<string, unknown>} job @param {string} loc */
function requireTransfer(job, loc) {
  const ref = actionInput(job["with"], "automation-ref")?.value;
  if (
    typeof ref !== "string" ||
    ref === "" ||
    (automationRefExpr.test(ref.trim()) && !ref.includes("needs."))
  ) {
    throw new Error(
      `${loc}: pass a pinned automation-ref or an output from the plan or host resolver`,
    );
  }
}

/** @param {Map<string, Record<string, unknown>>} workflows @param {Set<string>} releases */
function checkReleaseTransfers(workflows, releases) {
  for (const [file, workflow] of workflows) {
    const jobs = workflow["jobs"];
    if (!isRecord(jobs)) {
      continue;
    }
    const sources = automationSources(jobs);
    if (sources.trusted.length === 0 && !releases.has(file)) {
      continue;
    }
    for (const [id, raw] of Object.entries(jobs)) {
      const job = readRecord(raw);
      checkTransfer(job, sources, false, `${file}: ${id}`);
      const uses = job["uses"];
      const local =
        typeof uses === "string" && uses.startsWith("./")
          ? workflows.get(uses.slice(2))
          : undefined;
      if (local === undefined) {
        continue;
      }
      const required = requiredAutomationInput(local["on"]);
      if (required) {
        requireTransfer(job, `${file}: ${id}`);
      }
      const targets = readRecord(local["jobs"]);
      const resolvers = automationSources(targets);
      for (const [name, target] of Object.entries(targets)) {
        checkTransfer(readRecord(target), resolvers, required, `${String(uses)}: ${name}`);
      }
    }
  }
}

/**
 * Collects all external fitchmultz/.github refs (excluding unrelated baseline.y(a)ml) and literal
 * fitchmultz/.github checkout/automation-ref values when any workflow calls npm-release*.y(a)ml.
 * Returns [] if the repository has no automatic release workflows.
 * @param {Iterable<readonly [string, Record<string, unknown>]>} workflows
 * @param {Iterable<readonly [string, Record<string, unknown>]>} [actions]
 * @returns {ReleaseAutomationRef[]}
 */
export function collectReleaseAutomationRefs(workflows, actions = []) {
  /** @type {ReleaseAutomationRef[]} */
  const refs = [];
  /** @type {Set<string>} */
  const releases = new Set();

  const files = new Map(workflows);
  for (const [file, workflow] of files) {
    if (!isRecord(workflow["jobs"])) {
      continue;
    }
    for (const [id, job] of Object.entries(workflow["jobs"])) {
      if (isRecord(job) && collectJobRefs(file, id, job, refs)) {
        releases.add(file);
      }
    }
  }

  for (const [file, action] of actions) {
    if (isRecord(action["runs"]) && action["runs"]["using"] === "composite") {
      collectStepRefs(file, ["runs", "steps"], file, action["runs"]["steps"], refs);
    }
  }

  if (releases.size === 0) {
    return [];
  }
  checkReleaseTransfers(files, releases);
  return refs;
}

/**
 * Validates all workflow and action pins across a repository. When any workflow calls
 * an external fitchmultz/.github npm-release*.y(a)ml workflow, requires one identical lowercase
 * 40-hex SHA across all external fitchmultz/.github uses (except unrelated baseline.y(a)ml) and
 * literal automation checkouts/inputs.
 * @param {Iterable<readonly [string, Record<string, unknown>]>} workflows
 * @param {Iterable<readonly [string, Record<string, unknown>]>} [actions]
 * @returns {void}
 */
export function checkRepositoryWorkflowPins(workflows, actions = []) {
  const workflowEntries = [...workflows];
  const actionEntries = [...actions];
  for (const [file, workflow] of workflowEntries) {
    checkSingleWorkflow(file, workflow);
  }
  for (const [file, action] of actionEntries) {
    checkActionPins(file, action);
  }
  const refs = collectReleaseAutomationRefs(workflowEntries, actionEntries);
  const first = refs[0];
  for (const entry of refs) {
    if (entry.pinnedSha === null) {
      throw new Error(
        `${entry.location}: release-related fitchmultz/.github reference must be pinned to a full 40-character commit SHA`,
      );
    }
    if (first !== undefined && entry.ref !== first.ref) {
      throw new Error(
        `Release automation: found multiple SHAs: ${first.location} (${first.ref}) and ${entry.location} (${entry.ref}). Update all pins together with scripts/update-automation.mjs.`,
      );
    }
  }
}

/**
 * @param {string} file
 * @param {Record<string, unknown>} action
 * @returns {void}
 */
function checkActionPins(file, action) {
  const runs = readRecord(action["runs"], `${file}: missing runs`);
  if (runs["using"] === "composite") {
    checkStepPins(runs["steps"], file);
  } else if (runs["using"] === "docker") {
    const image = runs["image"];
    if (typeof image === "string" && image.startsWith("docker://")) {
      requireDigest(image.slice("docker://".length), `${file}: runs.image`);
    }
  }
}
