/**
 * Auto-verify: heuristic default verification commands for the auto-verify
 * feature (`Settings.autoVerify`).
 *
 * When a user has not configured explicit `autoVerifyCommands`, we look for
 * a well-known project verification entrypoint so a real command still runs
 * before a code-editing turn is presented as finished. Keep this list small
 * and conservative: a wrong guess (running the wrong script, or a slow one)
 * is worse than finding nothing and no-opping.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

interface PackageJsonScripts {
	scripts?: Record<string, string>;
}

const PREFERRED_NPM_SCRIPTS = ["check", "typecheck", "type-check", "lint", "test"];

function readPackageJsonScripts(packageJsonPath: string): Record<string, string> | undefined {
	try {
		const raw = readFileSync(packageJsonPath, "utf8");
		const parsed = JSON.parse(raw) as PackageJsonScripts;
		return parsed.scripts;
	} catch {
		return undefined;
	}
}

/**
 * Best-effort detection of a single verification command for `cwd`.
 *
 * v1 heuristic: an npm/Node project's `package.json` "scripts" entry, in
 * preference order (`check` > `typecheck` > `type-check` > `lint` > `test`).
 * Returns an empty array when nothing plausible is found -- callers must
 * treat that as "auto-verify has nothing to run", not an error.
 */
export function detectDefaultVerifyCommands(cwd: string): string[] {
	const packageJsonPath = join(cwd, "package.json");
	if (!existsSync(packageJsonPath)) {
		return [];
	}
	const scripts = readPackageJsonScripts(packageJsonPath);
	if (!scripts) {
		return [];
	}
	for (const scriptName of PREFERRED_NPM_SCRIPTS) {
		if (typeof scripts[scriptName] === "string" && scripts[scriptName].trim().length > 0) {
			return [`npm run ${scriptName}`];
		}
	}
	return [];
}
