import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { sha256, writeJson } from "../../scripts/json-io.mjs";
import { hostIdentity } from "../../scripts/hosts.mjs";

/** @import { HostIdentity } from "../../scripts/hosts.mjs" */

/**
 * Resolves the real installed Pi host from `PI_TEST_HOST`.
 * @returns {HostIdentity}
 */
export function requireNativeHost() {
  const hostDir = process.env["PI_TEST_HOST"];
  assert.ok(
    hostDir !== undefined && hostDir !== "",
    "PI_TEST_HOST must identify a real installed Pi consumer",
  );
  return hostIdentity(hostDir);
}

/**
 * Writes a JSON evidence record when `PI_COMPAT_EVIDENCE_DIR` is configured.
 * @param {string} name
 * @param {unknown} payload
 * @returns {void}
 */
export function recordEvidenceJson(name, payload) {
  const evidenceDir = process.env["PI_COMPAT_EVIDENCE_DIR"];
  if (evidenceDir === undefined || evidenceDir === "") {
    return;
  }
  mkdirSync(evidenceDir, { recursive: true });
  writeJson(join(evidenceDir, `${name}.json`), payload);
}

/**
 * Copies probe outputs to `PI_COMPAT_EVIDENCE_DIR` with SHA-256 verification when configured.
 * @param {string} probesDir
 * @param {string} name
 * @returns {void}
 */
export function copyProbeEvidence(probesDir, name) {
  const evidenceDir = process.env["PI_COMPAT_EVIDENCE_DIR"];
  if (evidenceDir === undefined || evidenceDir === "" || !existsSync(probesDir)) {
    return;
  }
  const destination = join(evidenceDir, name);
  const hashes = Object.fromEntries(
    readdirSync(probesDir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const fullPath = join(entry.parentPath, entry.name);
        return [relative(probesDir, fullPath).split(sep).join("/"), sha256(fullPath)];
      }),
  );
  cpSync(probesDir, destination, { recursive: true });
  for (const [file, hash] of Object.entries(hashes)) {
    assert.equal(sha256(join(destination, file)), hash);
  }
  writeJson(join(destination, "sha256.json"), hashes);
}
