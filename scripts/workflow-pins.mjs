import { join } from "node:path";
import { readObject } from "./json-io.mjs";
import { FULL_SHA_PATTERN, SHA256_PATTERN, isRecord, readRecord, records } from "./validation.mjs";

export const workflowFilePattern = /^\.github\/workflows\/[^/]+\.ya?ml$/;
export const actionFilePattern = /(?:^|\/)action\.ya?ml$/;

const firstPartyWorkflow = /^fitchmultz\/\.github\/\.github\/workflows\/[^/@\s]+\.ya?ml@main$/;
const workflowPinRule = "agent-baseline/workflow-pin";
const equivalentWorkflowPinRule = /^agent-baseline\/.*(?:workflow|sha-?pin)/i;

/** Reads matching scopes after the unconditional waiver gate has validated them and run probes. @param {string} root */
export function workflowPinWaiverScopes(root) {
  return records(readObject(join(root, ".fitchhub/standards-record.json"))["waivers"]).flatMap(
    (waiver) => {
      const rule = waiver["rule"];
      const scope = waiver["scope"];
      return typeof rule === "string" &&
        (rule === workflowPinRule || equivalentWorkflowPinRule.test(rule)) &&
        typeof scope === "string"
        ? [scope.replace(/\/+$/, "")]
        : [];
    },
  );
}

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

/** @param {unknown} steps @param {string} loc */
function checkStepPins(steps, loc) {
  for (const [index, step] of records(steps).entries()) {
    if ("uses" in step) {
      requirePin(step["uses"], `${loc} step ${index + 1} uses`);
    }
  }
}

/** @param {unknown} permissions */
const allowsOidc = (permissions) =>
  permissions === "write-all" || (isRecord(permissions) && permissions["id-token"] === "write");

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

/** @param {string} file @param {Record<string, unknown>} workflow @param {readonly string[]} waivedScopes */
export function checkWorkflowPins(file, workflow, waivedScopes) {
  const jobs = readRecord(workflow["jobs"], `${file}: missing jobs`);
  for (const [id, raw] of Object.entries(jobs)) {
    const loc = `${file}: ${id}`;
    const job = readRecord(raw, `${loc}: expected a job mapping`);
    const uses = job["uses"];
    if (typeof uses === "string" && firstPartyWorkflow.test(uses)) {
      const secrets = job["secrets"];
      const privileged =
        secrets === "inherit" ||
        (isRecord(secrets) && Object.keys(secrets).length > 0) ||
        allowsOidc(
          Object.hasOwn(job, "permissions") ? job["permissions"] : workflow["permissions"],
        );
      if (
        privileged &&
        !waivedScopes.some(
          (scope) => scope === "." || scope === file || file.startsWith(`${scope}/`),
        )
      ) {
        throw new Error(
          `${loc} uses: secret-bearing or OIDC workflow at @main requires an active ${workflowPinRule} waiver or a full commit SHA`,
        );
      }
    } else if ("uses" in job) {
      requirePin(uses, `${loc} uses`);
    }
    checkStepPins(job["steps"] ?? [], loc);
    checkJobContainers(job, loc);
  }
}

/** @param {string} file @param {Record<string, unknown>} action */
export function checkActionPins(file, action) {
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
