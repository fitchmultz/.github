import { readFileSync } from "node:fs";

const raw = readFileSync("package.json", "utf8");
/** @type {unknown} */
let manifest;
try {
  manifest = JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
} catch (error) {
  if (!(error instanceof SyntaxError)) {
    throw error;
  }
  console.error(`Invalid package.json: ${error.message}`);
  process.exit(1);
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** @param {unknown} value */
const object = (value) => (isRecord(value) ? value : {});

/** @param {unknown} value */
const trimmed = (value) => {
  if (typeof value !== "string") {
    return;
  }
  if (/[\r\n]/.test(value)) {
    console.error("Invalid multiline Node.js version from caller configuration");
    process.exit(1);
  }
  const clean = value.trim();
  return clean === "" ? undefined : clean;
};

const root = object(manifest);
const runtime = object(root["devEngines"])["runtime"];
/** @type {unknown[]} */
const entries = Array.isArray(runtime) ? runtime : [runtime];
const runtimeNode = entries
  .map(object)
  .find(
    (entry) =>
      typeof entry["name"] === "string" &&
      entry["name"].toLowerCase() === "node" &&
      trimmed(entry["version"]) !== undefined,
  );
const version =
  trimmed(object(root["volta"])["node"]) ??
  trimmed(runtimeNode?.["version"]) ??
  trimmed(object(root["engines"])["node"]);
if (version !== undefined) {
  process.stdout.write(version);
}
