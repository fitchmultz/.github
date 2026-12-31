import { parseJson, readObject } from "../../scripts/json-io.mjs";
import { isRecord, readArray, string } from "../../scripts/validation.mjs";
import { writeFileSync } from "node:fs";

const fixture = readObject("github.json");
const base = "https://api.github.com/repos/fitchmultz/.github";
const basePath = new URL(base).pathname;
/** @type {object[]} */
const requests = [];
process.on("exit", () => writeFileSync("requests.json", JSON.stringify(requests)));

/**
 * @param {string} method
 * @param {string} path
 * @param {string} search
 * @returns {Response | undefined}
 */
function findOverride(method, path, search) {
  const raw = fixture["overrides"];
  if (!isRecord(raw)) {
    return;
  }
  const target = path === "" ? "/" : path;
  const match = raw[`${method} ${target}${search}`] ?? raw[`${method} ${target}`];
  if (!isRecord(match)) {
    return;
  }
  const payload =
    typeof match["bodyText"] === "string" ? match["bodyText"] : JSON.stringify(match["json"] ?? {});
  const rawHeaders = isRecord(match["headers"]) ? match["headers"] : {};
  /** @type {Record<string, string>} */
  const headers = { "content-type": "application/json" };
  for (const [key, value] of Object.entries(rawHeaders)) {
    headers[key] = string(value);
  }
  const status = typeof match["status"] === "number" ? match["status"] : 500;
  const statusText = typeof match["statusText"] === "string" ? match["statusText"] : "";
  return new Response(payload, { status, statusText, headers });
}

/**
 * @param {URL} url
 * @param {string} path
 * @returns {Response}
 */
function getPage(url, path) {
  const page = Number(url.searchParams.get("page") ?? "1") - 1;
  if (path === "") {
    return Response.json({ default_branch: fixture["defaultBranch"] });
  }
  if (path === "/issues" && url.searchParams.get("state") === "all") {
    return Response.json(readArray(fixture["issuePages"])[page] ?? []);
  }
  if (
    path === "/actions/workflows/pi-canary.yml/runs" &&
    url.searchParams.get("branch") === string(fixture["defaultBranch"]) &&
    url.searchParams.get("status") === "completed"
  ) {
    return Response.json({ workflow_runs: readArray(fixture["runPages"])[page] ?? [] });
  }
  return new Response(null, { status: 404 });
}

/**
 * @param {string} method
 * @param {string} path
 * @returns {boolean}
 */
function isWritePath(method, path) {
  return (
    (method === "POST" && /^\/issues(?:\/\d+\/comments)?$/.test(path)) ||
    (method === "PATCH" && /^\/issues\/\d+$/.test(path))
  );
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const path = url.pathname.slice(basePath.length);
  const method = init?.method ?? "GET";
  const headers =
    init?.headers !== undefined ? Object.fromEntries(new Headers(init.headers).entries()) : {};
  const body = typeof init?.body === "string" ? parseJson(init.body, "GitHub request") : null;
  requests.push({ method, url: url.href, path, headers, body });

  if (!url.href.startsWith(`${base}/`) && url.href !== base) {
    return new Response(null, { status: 404 });
  }
  const override = findOverride(method, path, url.search);
  if (override !== undefined) {
    return override;
  }
  if (method === "GET") {
    return getPage(url, path);
  }
  if (isWritePath(method, path)) {
    return Response.json({});
  }
  return new Response(null, { status: 404 });
};
