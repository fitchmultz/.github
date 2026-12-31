import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, dirname } from "node:path";
import { parse } from "yaml";
import { readRecord, records, string } from "../../scripts/validation.mjs";

/** @param {string} name */
export function jobs(name) {
  const file = new URL(`../../.github/workflows/${name}.yml`, import.meta.url);
  return readRecord(readRecord(parse(readFileSync(file, "utf8")))["jobs"]);
}

/** @param {unknown} job */
export const steps = (job) => records(readRecord(job)["steps"]);

/** @param {ReturnType<typeof steps>} jobSteps @param {(step: Record<string, unknown>) => boolean} matches */
export function findStep(jobSteps, matches) {
  const step = jobSteps.find(matches);
  assert.ok(step, "Missing workflow step for the behavior under test");
  return step;
}

/** @param {ReturnType<typeof steps>} jobSteps @param {string} command */
export function findRun(jobSteps, command) {
  return findStep(jobSteps, ({ run }) => typeof run === "string" && run.includes(command));
}

/** @param {Record<string, unknown>} step @param {string} cwd @param {NodeJS.ProcessEnv} [env] */
export function runStep(step, cwd, env = {}) {
  return spawnSync("bash", ["-eo", "pipefail", "-c", string(step["run"])], {
    cwd,
    encoding: "utf8",
    env: { PATH: [dirname(process.execPath), process.env["PATH"]].join(delimiter), ...env },
  });
}

/** @param {Record<string, unknown>} step @param {string} action */
export function uses(step, action) {
  return typeof step["uses"] === "string" && step["uses"].startsWith(`${action}@`);
}
