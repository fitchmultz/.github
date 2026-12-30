import assert from "node:assert/strict";
import { hash as digestBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DefaultResourceLoader,
  getPackageDir,
  SettingsManager,
  VERSION,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { probeModel } from "./probe-model.mjs";

function packageBin(packageDir: string) {
  const manifestPath = join(packageDir, "package.json");
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.ok(
    typeof manifest === "object" &&
      manifest !== null &&
      !Array.isArray(manifest) &&
      "bin" in manifest,
    `Invalid host package.json in ${manifestPath}: expected an object with bin`,
  );
  const { bin } = manifest;
  assert.ok(
    typeof bin === "object" &&
      bin !== null &&
      !Array.isArray(bin) &&
      "pi" in bin &&
      typeof bin.pi === "string" &&
      bin.pi !== "",
    `Invalid bin.pi in ${manifestPath}: expected a non-empty string`,
  );
  return { pi: bin.pi };
}
export default function (pi: ExtensionAPI): void {
  pi.registerProvider(probeModel.provider, {
    baseUrl: "https://unused.invalid",
    apiKey: "offline-probe-only",
    api: "openai-completions",
    models: [
      {
        id: probeModel.id,
        name: "Compatibility observer",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
    streamSimple() {
      throw new Error("Compatibility observer must not start a model request");
    },
  });
  pi.registerCommand("compatibility-probe-internal", {
    description: "Record compatibility fixture provenance and shut down the fixture",
    handler: async (_args, ctx) => {
      // RPC has no theme UI. Load package themes after the CLI installs its native validator.
      const { PI_COMPAT_PACKAGE_DIR: directory, PI_COMPAT_OBSERVATION: observation } = process.env;
      assert.ok(
        directory !== undefined && directory !== "",
        "PI_COMPAT_PACKAGE_DIR must be a non-empty string",
      );
      assert.ok(
        observation !== undefined && observation !== "",
        "PI_COMPAT_OBSERVATION must be a non-empty string",
      );
      const resources = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: join(process.cwd(), "theme-profile"),
        settingsManager: SettingsManager.inMemory({ packages: [directory] }),
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
      });
      await resources.reload();
      const { themes, diagnostics } = resources.getThemes();
      assert.deepEqual(
        diagnostics,
        [],
        `Packaged theme acceptance failed: ${JSON.stringify(diagnostics)}`,
      );
      const packageDir = getPackageDir();
      const hash = (file: string) => digestBytes("sha256", readFileSync(file), "hex");
      const bin = packageBin(packageDir);
      const model = ctx.model;
      const selected = model && ctx.modelRegistry.find(model.provider, model.id);
      if (model) {
        assert.ok(selected, "Selected model missing from registry");
      }
      writeFileSync(
        observation,
        JSON.stringify(
          {
            packageDir,
            version: VERSION,
            indexSha256: hash(join(packageDir, "dist/index.js")),
            cliSha256: hash(join(packageDir, bin.pi)),
            tools: pi.getAllTools().map(({ name, sourceInfo }) => ({ name, sourceInfo })),
            activeTools: pi.getActiveTools(),
            commands: pi.getCommands(),
            providers: [
              ...new Set(ctx.modelRegistry.getAll().map(({ provider }) => provider)),
            ].sort(),
            selectedModel: model ? { provider: model.provider, id: model.id } : null,
            availableModels: ctx.modelRegistry
              .getAvailable()
              .map(({ provider, id }) => ({ provider, id })),
            selectedModelConfiguredAuth: selected
              ? ctx.modelRegistry.hasConfiguredAuth(selected)
              : null,
            modelRegistryErrorPresent: ctx.modelRegistry.getError() !== undefined,
            themes: themes.map(({ name, sourcePath }) => ({ name, sourcePath })),
          },
          null,
          2,
        ),
      );
      ctx.shutdown();
    },
  });
}
