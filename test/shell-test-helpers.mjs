import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * @param {string} binDir
 * @param {string} name
 * @param {string} body
 * @returns {void}
 */
export function writeTool(binDir, name, body) {
  const target = join(binDir, name);
  writeFileSync(target, `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`);
  chmodSync(target, 0o755);
}

/**
 * @param {import("node:stream").Readable} stream
 * @returns {Promise<string>}
 */
export async function drainStream(stream) {
  let text = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) {
    text += String(chunk);
  }
  return text;
}

/**
 * @param {string} binDir
 * @param {string} [fallbackMv]
 * @returns {void}
 */
export function installDarwinMvShim(binDir, fallbackMv = "/bin/mv") {
  if (process.platform !== "darwin") {
    return;
  }
  writeTool(
    binDir,
    "mv",
    `if [ "\${1:-}" = "-fT" ] && [ "\${2:-}" = "--" ] && [ "$#" -eq 4 ]; then
  exec "${process.execPath}" -e 'import { renameSync } from "node:fs"; renameSync(process.argv[1], process.argv[2]);' -- "$3" "$4"
fi
exec "${fallbackMv}" "$@"`,
  );
}
