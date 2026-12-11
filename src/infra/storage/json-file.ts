import { promises as fs } from "node:fs";
import { atomicWriteJson } from "./atomic-write.js";

export async function readJsonIfExists<T = unknown>(filePath: string): Promise<T | undefined> {
	try {
		return JSON.parse(await fs.readFile(filePath, "utf8")) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function readObjectJsonIfExists(filePath: string): Promise<Record<string, unknown>> {
	const parsed = await readJsonIfExists<unknown>(filePath);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	return parsed as Record<string, unknown>;
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
	await atomicWriteJson(filePath, value);
}
