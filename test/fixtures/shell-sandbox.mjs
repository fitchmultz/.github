import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** @param {import("node:test").TestContext} t @param {string} name @param {readonly string[]} [tools] */
export function shellSandbox(t, name, tools) {
  const temp = mkdtempDisposableSync(join(tmpdir(), `pi-${name}-`));
  t.after(() => temp.remove());
  const root = temp.path;
  const bin = join(root, "bin");
  mkdirSync(bin);
  let systemPath = "/usr/bin:/bin";
  if (tools !== undefined) {
    systemPath = join(root, "system-bin");
    mkdirSync(systemPath);
    for (const tool of tools) {
      const source = existsSync(`/usr/bin/${tool}`) ? `/usr/bin/${tool}` : `/bin/${tool}`;
      symlinkSync(source, join(systemPath, tool));
    }
  }
  const script = fileURLToPath(new URL(`../../scripts/${name}.sh`, import.meta.url));
  /** @type {NodeJS.ProcessEnv} */
  const env = { HOME: root, PATH: `${bin}:${systemPath}` };
  return {
    root,
    bin,
    env,
    /** @param {...string} args */
    run: (...args) => spawnSync("bash", [script, ...args], { cwd: root, env, encoding: "utf8" }),
    /** @param {string} mask @param {...string} args */
    runWithUmask: (mask, ...args) =>
      spawnSync("bash", ["-c", 'umask "$1"; shift; exec bash "$@"', "_", mask, script, ...args], {
        cwd: root,
        env,
        encoding: "utf8",
      }),
    /** @param {...string} args */
    spawnRun: (...args) => spawn("bash", [script, ...args], { cwd: root, env, stdio: "pipe" }),
  };
}

/** @param {string} path */
export function readLines(path) {
  if (!existsSync(path)) {
    return [];
  }
  const text = readFileSync(path, "utf8").trimEnd();
  return text === "" ? [] : text.split("\n");
}
