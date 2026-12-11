import { promises as fs } from "node:fs";
import path from "node:path";

const SENSITIVE_SEGMENT = /^(?:\.env(?:\..*)?|\.git|\.pi|\.worktrees|\.ssh|\.npmrc|\.netrc|\.pypirc|auth\.json|node_modules|id_(?:rsa|ed25519)(?:\..*)?|(?:.*[-_.])?(?:credentials?|secrets?|tokens?)(?:[-_.].*)?|.*\.(?:pem|key|p12|pfx))$/i;

export function isSensitiveProjectPath(relative: string): boolean {
	return relative.split(path.sep).some((segment) => SENSITIVE_SEGMENT.test(segment));
}

function isWithin(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export async function resolveProjectPath(cwd: string, inputPath: unknown): Promise<string> {
	const value = typeof inputPath === "string" && inputPath.trim() ? inputPath.trim().replace(/^@/, "") : ".";
	const root = await fs.realpath(cwd);
	const absolute = path.resolve(root, value);
	if (!isWithin(root, absolute) || isSensitiveProjectPath(path.relative(root, absolute))) {
		throw Object.assign(new Error("Seeder access outside the project or to sensitive paths is disabled."), { code: "EPROJECTPATH" });
	}
	const physical = await fs.realpath(absolute);
	if (!isWithin(root, physical) || isSensitiveProjectPath(path.relative(root, physical))) {
		throw Object.assign(new Error("Seeder access outside the project or to sensitive paths is disabled."), { code: "EPROJECTPATH" });
	}
	return physical;
}
