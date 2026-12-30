import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { readRecord } from "./validation.mjs";

const MAX_TEXT_BYTES = 32 * 1024 * 1024;

/**
 * @param {string} file
 * @returns {string}
 */
function readBoundedText(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    assert.ok(stat.isFile(), `${file}: Expected a regular file`);
    const sizeError = `${file}: Text exceeds ${String(MAX_TEXT_BYTES)} bytes`;
    assert.ok(stat.size <= MAX_TEXT_BYTES, sizeError);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks = [];
    let remaining = MAX_TEXT_BYTES;
    while (remaining > 0) {
      const bytes = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      if (bytes === 0) {
        break;
      }
      chunks.push(decoder.decode(buffer.subarray(0, bytes), { stream: true }));
      remaining -= bytes;
    }
    if (remaining === 0) {
      // The file can grow after the first fstat; never read past the bound to check for EOF.
      assert.ok(fstatSync(fd).size <= MAX_TEXT_BYTES, sizeError);
    }
    chunks.push(decoder.decode());
    return chunks.join("");
  } catch (error) {
    if (
      error instanceof TypeError &&
      "code" in error &&
      error.code === "ERR_ENCODING_INVALID_ENCODED_DATA"
    ) {
      throw new TypeError(`${file}: Invalid UTF-8`, { cause: error });
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} text
 * @param {string} label
 * @returns {unknown}
 */
export function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${label}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

/**
 * @param {string} file
 * @returns {unknown}
 */
export function readJson(file) {
  return parseJson(readBoundedText(file), file);
}

/**
 * @param {string} path
 * @returns {Record<string, unknown>}
 */
export const readObject = (path) => readRecord(readJson(path), `${path}: Expected a JSON object`);

/** @param {string} directory */
function fsyncDirectory(directory) {
  const dirFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(dirFd);
  } catch (error) {
    try {
      closeSync(dirFd);
    } catch {
      // Best-effort close; never mask the original fsync error.
    }
    throw error;
  }
  closeSync(dirFd);
}

/**
 * @param {string} file
 * @param {string | NodeJS.ArrayBufferView} bytes
 * @param {string} [prefix]
 */
export function writeAtomicFile(file, bytes, prefix = ".json-") {
  const parent = dirname(file);
  const temporary = join(parent, `${prefix}${randomUUID()}.tmp`);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  const mode = stat?.isFile() === true ? stat.mode & 0o777 : undefined;
  const fd = openSync(temporary, "wx", mode);
  let closed = false;
  try {
    try {
      writeFileSync(fd, bytes);
      if (mode !== undefined) {
        fchmodSync(fd, mode);
      }
      fsyncSync(fd);
    } catch (error) {
      closed = true;
      try {
        closeSync(fd);
      } catch {
        // Best-effort close; never mask the original write or fsync error.
      }
      throw error;
    }
    closed = true;
    closeSync(fd);
    renameSync(temporary, file);
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close; never mask the original error.
      }
    }
    try {
      rmSync(temporary, { force: true });
    } catch {
      // Best-effort cleanup; never mask the original write or rename error.
    }
    throw error;
  }
  fsyncDirectory(parent);
}

/**
 * @param {string} file
 * @param {unknown} value
 */
export function writeJson(file, value) {
  let json;
  try {
    json = JSON.stringify(value, null, 2);
  } catch (error) {
    throw new TypeError(`Cannot serialize JSON for ${file}`, { cause: error });
  }
  assert.ok(typeof json === "string", `Cannot serialize JSON for ${file}`);
  writeAtomicFile(file, `${json}\n`, ".json-");
}

/**
 * @param {string} file
 * @returns {string}
 */
export function sha256(file) {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(file, "r");
  try {
    let bytes = readSync(fd, buffer);
    while (bytes > 0) {
      hash.update(buffer.subarray(0, bytes));
      bytes = readSync(fd, buffer);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * @param {NodeJS.ArrayBufferView} bytes
 * @returns {string}
 */
export const sha256Hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/**
 * @param {NodeJS.ArrayBufferView} bytes
 * @returns {string}
 */
export const sha512Sri = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
