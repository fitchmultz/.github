import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isScalar, parseDocument } from "yaml";
import { writeAtomicFile } from "./json-io.mjs";
import { FULL_SHA_PATTERN, readRecord } from "./validation.mjs";
import {
  actionFilePattern,
  collectReleaseAutomationRefs,
  workflowFilePattern,
} from "./workflow-pins.mjs";
import { worktreePaths } from "./workspace.mjs";

/** @import { ReleaseAutomationRef } from "./workflow-pins.mjs" */
/** @typedef {ReturnType<typeof parseWorkflow>} Workflow */

const usage = "Usage from the caller root: node PATH_TO_SHARED/scripts/update-automation.mjs SHA";

/** @param {string} file @param {string} source */
function parseWorkflow(file, source) {
  const document = parseDocument(source);
  const error = document.errors[0];
  if (error !== undefined) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
  return { source, document, record: readRecord(document.toJS(), `${file}: expected a mapping`) };
}

/** @param {Map<string, Workflow>} workflows */
function releaseRefs(workflows) {
  const records = Array.from(
    workflows,
    ([file, { record }]) => /** @type {const} */ ([file, record]),
  );
  return collectReleaseAutomationRefs(
    records.filter(([file]) => workflowFilePattern.test(file)),
    records.filter(([file]) => actionFilePattern.test(file)),
  );
}

/** @param {Workflow} workflow @param {ReleaseAutomationRef} entry */
function refRange({ document, source }, { yamlPath, location, raw, ref }) {
  const node = document.getIn(yamlPath, true);
  const range = isScalar(node) ? node.range : undefined;
  if (range === undefined || range === null) {
    throw new Error(`${location}: write this automation ref as a literal YAML scalar`);
  }
  const [start, end] = range;
  const offset = source.slice(start, end).lastIndexOf(raw);
  if (offset === -1) {
    throw new Error(`${location}: cannot locate the literal automation ref in the YAML source`);
  }
  const refEnd = start + offset + raw.length;
  return { start: refEnd - ref.length, end: refEnd };
}

/** @param {Map<string, Workflow>} workflows @param {ReleaseAutomationRef[]} refs @param {string} sha */
function planUpdate(workflows, refs, sha) {
  /** @type {Map<string, Array<ReturnType<typeof refRange>>>} */
  const edits = new Map();
  for (const entry of refs) {
    if (entry.pinnedSha === sha) {
      continue;
    }
    if (entry.pinnedSha === null && entry.ref !== "main") {
      throw new Error(`${entry.location}: expected main or an existing full commit SHA`);
    }
    const workflow = workflows.get(entry.file);
    if (workflow === undefined) {
      throw new Error(`${entry.location}: workflow not found`);
    }
    const ranges = edits.get(entry.file) ?? [];
    ranges.push(refRange(workflow, entry));
    edits.set(entry.file, ranges);
  }
  return edits;
}

function readAutomationFiles() {
  /** @type {Map<string, Workflow>} */
  const workflows = new Map();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (const file of worktreePaths(process.cwd())) {
    if (!workflowFilePattern.test(file) && !actionFilePattern.test(file)) {
      continue;
    }
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry === undefined) {
      continue;
    }
    if (!entry.isFile() || realpathSync(file) !== resolve(file)) {
      throw new Error(`${file}: expected a regular workflow or action file`);
    }
    workflows.set(file, parseWorkflow(file, decoder.decode(readFileSync(file))));
  }
  return workflows;
}

/** @param {string[]} args */
function updateAutomation([sha, ...rest]) {
  if (sha === undefined || rest.length !== 0 || !FULL_SHA_PATTERN.test(sha)) {
    throw new Error(`${usage}\nSHA must be a full lowercase 40-character commit SHA.`);
  }
  const workflows = readAutomationFiles();
  const refs = releaseRefs(workflows);
  if (refs.length === 0) {
    throw new Error(".github/workflows: no first-party release automation refs found");
  }
  const edits = planUpdate(workflows, refs, sha);
  for (const [file, ranges] of edits) {
    const workflow = workflows.get(file);
    if (workflow === undefined) {
      throw new Error(`${file}: workflow not found`);
    }
    let { source } = workflow;
    // Work backwards so every range still points into the original source.
    for (const { start, end } of ranges.sort((a, b) => b.start - a.start)) {
      source = source.slice(0, start) + sha + source.slice(end);
    }
    workflows.set(file, parseWorkflow(file, source));
  }
  const updated = releaseRefs(workflows);
  if (updated.length !== refs.length || updated.some((entry) => entry.pinnedSha !== sha)) {
    throw new Error(`The proposed workflows do not all pin release automation to ${sha}`);
  }
  for (const [file, { source }] of workflows) {
    if (edits.has(file)) {
      writeAtomicFile(file, source, ".update-automation-");
    }
  }
  console.log(`Release automation is pinned to ${sha} (${edits.size} files changed).`);
}

if (import.meta.main) {
  try {
    updateAutomation(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
