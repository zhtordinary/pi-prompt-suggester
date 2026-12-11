import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function atomicWriteText(filePath: string, contents: string): Promise<void> {
	const directory = path.dirname(filePath);
	await fs.mkdir(directory, { recursive: true });
	const tempPath = path.join(directory, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
	try {
		await fs.writeFile(tempPath, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
		await fs.rename(tempPath, filePath);
	} finally {
		await fs.unlink(tempPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
	}
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
	await atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
