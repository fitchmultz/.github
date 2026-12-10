import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

export function execNpmSync(args, options = {}) {
	const { node = process.execPath, npm, ...execOptions } = options;
	if (npm) {
		if (!existsSync(npm)) throw new Error(`Cannot locate the npm CLI: ${npm}`);
		return execFileSync(node, [npm, ...args], execOptions);
	}
	return execFileSync("npm", args, execOptions);
}
