import { promises as fs } from "node:fs";
import path from "node:path";

/** The lock directory matches Reader's resource-config-file writer. */
export async function withConfigLock<T>(filePath: string, action: (assertOwned: () => Promise<void>) => Promise<T>): Promise<T> {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const lock = `${filePath}.lock`;
	try {
		await fs.mkdir(lock);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Configuration is being modified; try again.");
		throw error;
	}
	const identity = await fs.stat(lock);
	let active = true;
	const assertOwned = async () => {
		const current = await fs.stat(lock).catch(() => undefined);
		if (!current || current.ino !== identity.ino || current.dev !== identity.dev) throw new Error("Configuration lock ownership changed.");
	};
	const heartbeat = setInterval(() => {
		if (!active) return;
		void assertOwned().then(() => fs.utimes(lock, new Date(), new Date())).catch(() => {});
	}, 10_000);
	heartbeat.unref();
	try {
		return await action(assertOwned);
	} finally {
		active = false;
		clearInterval(heartbeat);
		await assertOwned();
		await fs.rmdir(lock);
	}
}
