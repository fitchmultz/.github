// Temporary compatibility shim re-exporting helpers split into domain modules in #273
// while downstream repository scripts and workflows migrate to direct module imports.
export { entryFromManifest, fleetLanes, runnerPlatform } from "./fleet.mjs";
export {
  appendGitHubOutput,
  appendStepSummary,
  GITHUB_API_VERSION,
  githubHeaders,
  parseJsonResponse,
} from "./github-actions.mjs";
export { readJson, readObject, sha256, sha256Hex, sha512Sri, writeJson } from "./json-io.mjs";
export { codingAgent, normalizeRepoUrl, NPM_REGISTRY, publishedMetadata } from "./npm-registry.mjs";
export { concurrently, consoleReporter, run, spawnCapture } from "./process.mjs";
export {
  compareCodeUnits,
  errorMessage,
  FULL_SHA_PATTERN,
  isOutsideDirectory,
  isPositiveSafeInteger,
  isRecord,
  present,
  readArray,
  readMatch,
  readRecord,
  records,
  REPO_SLUG_PATTERN,
  RUN_ID_PATTERN,
  SHA256_PATTERN,
  string,
} from "./validation.mjs";
export {
  FORK_INSTALL_FILES,
  isolatedEnvironment,
  stageSource,
  worktreePaths,
} from "./workspace.mjs";
