import { promises as fs } from "node:fs";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { readJsonIfExists } from "../storage/json-file.js";
import { extractLegacyInteractionSnapshots, extractUsageTotals } from "./session-state-data.js";
import { stateFilePath } from "./session-storage-context.js";
import {
	STORE_SCHEMA_VERSION,
	type PersistedSessionMetadata,
	type PersistedUsageState,
	type SessionReadableManager,
	type SessionStorageContext,
} from "./session-state-types.js";

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function hasAnyInteractionFile(dirPath: string): Promise<boolean> {
	try {
		const entries = await fs.readdir(dirPath);
		return entries.some((entry) => entry.endsWith(".json"));
	} catch {
		return false;
	}
}

export async function ensureSessionMigration(params: {
	context: SessionStorageContext;
	cwd: string;
	getSessionManager: () => SessionReadableManager | undefined;
	migrationTasks: Map<string, Promise<void>>;
	createIfAbsent?: boolean;
	onFinished?: () => void;
}): Promise<void> {
	const migrationKey = params.context.storageDir!;
	while (true) {
		const existingTask = params.migrationTasks.get(migrationKey);
		if (!existingTask) break;
		await existingTask;
		if (!params.createIfAbsent) return;
		const existingMeta = await readJsonIfExists<PersistedSessionMetadata>(params.context.metaFile!);
		if (existingMeta?.schemaVersion === STORE_SCHEMA_VERSION) return;
	}
	const task = performMigration(params).finally(() => {
		if (params.migrationTasks.get(migrationKey) === task) {
			params.migrationTasks.delete(migrationKey);
		}
		params.onFinished?.();
	});
	params.migrationTasks.set(migrationKey, task);
	await task;
}

async function performMigration(params: {
	context: SessionStorageContext;
	cwd: string;
	getSessionManager: () => SessionReadableManager | undefined;
	createIfAbsent?: boolean;
}): Promise<void> {
	const { context, cwd, getSessionManager, createIfAbsent = false } = params;
	const existingMeta = await readJsonIfExists<PersistedSessionMetadata>(context.metaFile!);
	if (existingMeta?.schemaVersion === STORE_SCHEMA_VERSION) return;

	const sessionManager = getSessionManager();
	const allEntries = sessionManager?.getEntries() ?? [];
	const usageTotals = extractUsageTotals(allEntries);
	const legacySnapshots = extractLegacyInteractionSnapshots(allEntries);
	const importedLegacyEntries = legacySnapshots.size > 0 || usageTotals.hasLedger;
	if (!createIfAbsent && !importedLegacyEntries) {
		const hasPersistedData =
			(await pathExists(context.usageFile!)) || (await hasAnyInteractionFile(context.interactionDir!));
		if (!hasPersistedData) return;
	}

	await fs.mkdir(context.storageDir!, { recursive: true });
	await fs.mkdir(context.interactionDir!, { recursive: true });
	for (const [entryId, interaction] of legacySnapshots.entries()) {
		await atomicWriteJson(stateFilePath(context.interactionDir!, entryId), interaction);
	}

	if (!(await readJsonIfExists<PersistedUsageState>(context.usageFile!))) {
		await atomicWriteJson(context.usageFile!, {
			schemaVersion: STORE_SCHEMA_VERSION,
			suggestionUsage: usageTotals.suggester,
			seederUsage: usageTotals.seeder,
			updatedAt: new Date().toISOString(),
		} satisfies PersistedUsageState);
	}

	await atomicWriteJson(context.metaFile!, {
		schemaVersion: STORE_SCHEMA_VERSION,
		sessionId: context.sessionId,
		sessionFile: context.sessionFile,
		cwd: sessionManager?.getCwd() ?? cwd,
		ignoreLegacyPiSessionEntries: true,
		legacyMigration: {
			performedAt: new Date().toISOString(),
			importedLegacyEntries,
			legacyStateEntryCount: legacySnapshots.size,
			legacyUsageEntryCount: usageTotals.legacyUsageEntryCount,
			note: "Legacy suggester-state/suggester-usage pi session entries were imported once into extension-owned storage and are ignored afterwards.",
		},
	} satisfies PersistedSessionMetadata);
}
