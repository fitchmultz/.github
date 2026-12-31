import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { aptSandbox } from "./fixtures/apt-install.mjs";
import { blockingTool, interruptShell } from "./fixtures/shell-interrupt.mjs";
import { writeTool } from "./fixtures/shell-tools.mjs";

for (const [tool, signal, code, remaining] of /** @type {const} */ ([
  ["python3", "SIGTERM", 143, ["google-chrome.sources"]],
  ["tee", "SIGHUP", 129, []],
  ["tee", "SIGINT", 130, []],
])) {
  await test(
    `reaps interrupted ${tool} and cleans staging on ${signal}`,
    { timeout: 10_000 },
    async (t) => {
      const h = aptSandbox(t, { hosted: true });
      writeTool(h.bin, tool, blockingTool);
      await interruptShell(t, h.spawnRun("zstd"), signal, code);
      assert.deepEqual(readdirSync(h.sourcesDir), remaining);
      assert.deepEqual(h.events(), []);
    },
  );
}
