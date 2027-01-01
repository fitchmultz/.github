import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { present } from "./validation.mjs";

export const GITHUB_API_VERSION = "2022-11-28";

/**
 * Reads the next URI reference without treating commas inside URLs or quotes as separators.
 * @param {string | null} link
 * @returns {string | null}
 */
export function parseNextLink(link) {
  for (const [, href, parameters] of (link ?? "").matchAll(
    /<([^>]*)>((?:[^,"<]|"(?:\\.|[^"\\])*")*)/g,
  )) {
    for (const [, name, value] of (parameters ?? "").matchAll(
      /;\s*([^\s;=]+)(?:\s*=\s*("(?:\\.|[^"\\])*"|[^\s;]+))?/g,
    )) {
      if (name?.toLowerCase() === "rel") {
        if ((value ?? "").replace(/^"|"$/g, "").toLowerCase().split(/\s+/).includes("next")) {
          return href ?? null;
        }
        break;
      }
    }
  }
  return null;
}

/**
 * GitHub REST headers, authenticated when GH_TOKEN is set.
 * @param {string} [token]
 * @returns {Record<string, string>}
 */
export function githubHeaders(token = process.env["GH_TOKEN"]) {
  /** @type {Record<string, string>} */
  const headers = { Accept: "application/vnd.github+json" };
  if (token !== undefined) {
    assert.ok(token.trim() !== "" && !/[^\x20-\x7E]/.test(token), "Invalid GH_TOKEN");
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

/**
 * @param {Record<string, string | number | boolean>} fields
 * @param {NodeJS.ProcessEnv} [env]
 */
export function appendGitHubOutput(fields, env = process.env) {
  const output = env["GITHUB_OUTPUT"];
  if (present(output)) {
    const lines = Object.entries(fields).map(([key, value]) => {
      const text = String(value);
      assert.ok(key !== "" && !/[\0\r\n=]/.test(key), "Invalid GitHub output key");
      assert.ok(!/[\0\r\n]/.test(text), "Invalid GitHub output value");
      return `${key}=${text}\n`;
    });
    appendFileSync(output, lines.join(""));
  }
}

/**
 * @param {string} markdown
 * @param {NodeJS.ProcessEnv} [env]
 */
export function appendStepSummary(markdown, env = process.env) {
  const summary = env["GITHUB_STEP_SUMMARY"];
  if (present(summary)) {
    appendFileSync(summary, `${markdown}\n`);
  }
}

/**
 * @param {string} service
 * @param {string} method
 * @param {URL} url
 * @param {number} status
 * @param {string} text
 * @returns {unknown}
 */
export function parseJsonResponse(service, method, url, status, text) {
  try {
    return JSON.parse(text);
  } catch (cause) {
    // V8 may include response bytes in both the message and stack.
    if (cause instanceof SyntaxError) {
      cause.message = "Response is not valid JSON";
      delete cause.stack;
    }
    throw new Error(
      `${service} ${method} ${url.origin}${url.pathname}: invalid JSON (HTTP ${String(status)})`,
      {
        cause,
      },
    );
  }
}
