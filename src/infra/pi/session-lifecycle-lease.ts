import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type SessionLifecycleLeaseMode = "shared" | "exclusive";

export function acquireSessionLifecycleLease(
	agentDir: string,
	sessionId: string,
	mode: SessionLifecycleLeaseMode = "shared",
): () => void {
	if (typeof sessionId !== "string" || !sessionId || (mode !== "shared" && mode !== "exclusive")) {
		throw new TypeError("Invalid session lifecycle lease");
	}
	fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	const root = path.join(fs.realpathSync(agentDir), "session-lifecycle-locks");
	try {
		fs.mkdirSync(root, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const info = fs.lstatSync(root);
	if (!info.isDirectory() || info.isSymbolicLink() || fs.realpathSync(root) !== root) {
		throw new Error("Session lifecycle lock directory must be physical");
	}
	const file = path.join(root, `${createHash("sha256").update(sessionId).digest("hex")}.sqlite`);
	try {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
			throw new Error("Session lifecycle lock must be a single-link regular file");
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	let db: DatabaseSync | undefined;
	try {
		db = new DatabaseSync(file);
		fs.chmodSync(file, 0o600);
		db.exec(
			mode === "exclusive"
				? "PRAGMA busy_timeout=0; BEGIN EXCLUSIVE"
				: "PRAGMA busy_timeout=0; BEGIN; SELECT name FROM sqlite_schema LIMIT 1",
		);
	} catch (error) {
		try {
			db?.close();
		} catch {
			/* preserve acquisition failure */
		}
		const errcode = (error as { errcode?: unknown }).errcode;
		if (errcode === 5 || errcode === 6) {
			throw Object.assign(new Error("Session lifecycle lock conflict"), { code: "ELOCKED", cause: error });
		}
		throw error;
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		try {
			db!.exec("ROLLBACK");
		} finally {
			db!.close();
		}
	};
}
