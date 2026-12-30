import assert from "node:assert/strict";
import { isAbsolute, relative, sep } from "node:path";

export const FULL_SHA_PATTERN = /^[a-f0-9]{40}$/;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const RUN_ID_PATTERN = /^[1-9]\d*$/;
export const REPO_SLUG_PATTERN = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

/**
 * Parsed JSON objects keep unknown field values until each field is checked.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
export function isRecord(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  /** @type {unknown} */
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * @param {unknown} value
 * @param {string} [message]
 * @returns {Record<string, unknown>}
 */
export function readRecord(value, message = "Expected a JSON object") {
  assert.ok(isRecord(value), message);
  return value;
}

/**
 * @param {unknown} value
 * @param {string} [message]
 * @returns {readonly unknown[]}
 */
export function readArray(value, message = "Expected an array") {
  assert.ok(Array.isArray(value), message);
  return value;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>[]}
 */
export const records = (value) => readArray(value).map((item) => readRecord(item));

/**
 * @param {unknown} value
 * @param {string} [message]
 * @returns {string}
 */
export function string(value, message = "Expected a string") {
  assert.ok(typeof value === "string", message);
  return value;
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export const present = (value) => typeof value === "string" && value !== "";

/**
 * @param {unknown} value
 * @param {RegExp} pattern
 * @param {string} [message]
 * @returns {string}
 */
export function readMatch(value, pattern, message) {
  assert.ok(typeof value === "string", message ?? `Expected a string matching ${String(pattern)}`);
  assert.match(value, pattern, message);
  return value;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
export const isPositiveSafeInteger = (value) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareCodeUnits(a, b) {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/**
 * @param {string} base
 * @param {string} target
 * @returns {boolean}
 */
export function isOutsideDirectory(base, target) {
  const path = relative(base, target);
  return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export const errorMessage = (error) =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);
