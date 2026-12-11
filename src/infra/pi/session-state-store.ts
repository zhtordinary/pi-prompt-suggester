import { promises as fs } from "node:fs";
import path from "node:path";
import type { StateStore } from "../../app/ports/state-store.js";
import { INITIAL_RUNTIME_STATE, type RuntimeState } from "../../domain/state.js";
import { addUsageStats } from "../../domain/usage.js";
import type { SuggestionUsage } from "../../domain/suggestion.js";
import { atomicWriteJson } from "../storage/atomic-write.js";
import { readJsonIfExists } from "../storage/json-file.js";
import { projectSuggesterDir } from "../storage/suggester-paths.js";
import {
	emptyUsagePair,
	normalizeInteractionState,
	toPersistedInteractionState,
	toRuntimeState,
} from "./session-state-data.js";
import { ensureSessionMigration } from "./session-migration.js";
import { SessionUsageLedger } from "./session-usage-ledger.js";
import { createSessionStorageContext, normalizeSessionKey, stateFilePath } from "./session-storage-context.js";
import {
	ROOT_STATE_KEY,
	type InMemorySessionState,
	type PersistedInteractionState,
	type SessionReadableManager,
	type SessionStorageContext,
} from "./session-state-types.js";

const MAX_INTERACTION_SNAPSHOTS = 16;

function collectBranchTipFilenames(sessionManager: SessionReadableManager | undefined): Set<string> {
	const entries = sessionManager?.getEntries?.() ?? [];
	if (entries.length === 0) return new Set();
	const parentIds = new Set<string>();
	for (const entry of entries) {
		if (entry.parentId) parentIds.add(entry.parentId);
	}
	const tips = new Set<string>();
	for (const entry of entries) {
		if (!parentIds.has(entry.id)) {
			tips.add(`${normalizeSessionKey(entry.id)}.json`);
		}
	}
	return tips;
}

export class SessionStateStore implements StateStore {
	private readonly inMemory = new Map<string, InMemorySessionState>();
	private readonly migrationTasks = new Map<string, Promise<void>>();
	private readonly pendingWrites = new Set<Promise<void>>();
	private readonly usageLedger = new SessionUsageLedger();
	private closing = false;
	private shutdownTask: Promise<void> | undefined;

	public constructor(
		private readonly cwd: string,
		private readonly getSessionManager: () => SessionReadableManager | undefined,
		private readonly projectStorageDir: string = projectSuggesterDir(cwd),
		private readonly onRecordedUsage?: (context: SessionStorageContext, kind: "suggester" | "seeder", usage: SuggestionUsage) => Promise<void>,
		private readonly onArchiveIdle?: () => void,
	) {}

	public async load(): Promise<RuntimeState> {
		const context = this.getStorageContext();
		if (!context) return INITIAL_RUNTIME_STATE;

		if (!context.persistent) {
			const current = this.inMemory.get(context.sessionId);
			return current ? toRuntimeState(current.interaction, current.usage) : INITIAL_RUNTIME_STATE;
		}

		if (this.closing) return INITIAL_RUNTIME_STATE;
		await this.ensureMigrated(context, false);
		const interaction = await this.loadInteractionState(context);
		const usage = await this.usageLedger.load(context);
		return toRuntimeState(interaction, usage);
	}

	public async save(state: RuntimeState): Promise<void> {
		if (this.closing) return;
		const context = this.getStorageContext();
		if (!context) return;

		const interaction = toPersistedInteractionState(state);
		if (!context.persistent) {
			const current = this.inMemory.get(context.sessionId) ?? { interaction, usage: emptyUsagePair() };
			current.interaction = interaction;
			this.inMemory.set(context.sessionId, current);
			return;
		}

		await this.trackWrite(async () => {
			if (this.closing) return;
			await this.ensureMigrated(context, true);
			if (this.closing) return;
			await fs.mkdir(context.interactionDir!, { recursive: true });
			if (this.closing) return;
			await atomicWriteJson(stateFilePath(context.interactionDir!, context.currentKey), interaction);
			if (!this.closing) {
				await this.pruneInteractionSnapshots(context.interactionDir!, context.currentKey);
			}
		});
	}

	public async recordUsage(kind: "suggester" | "seeder", usage: SuggestionUsage): Promise<void> {
		if (this.closing) return;
		const context = this.getStorageContext();
		if (!context) return;
		if (usage.accounting && (normalizeSessionKey(usage.accounting.sessionId) !== context.sessionId || usage.accounting.sessionFile !== context.sessionFile)) return;

		if (!context.persistent) {
			const current = this.inMemory.get(context.sessionId) ?? {
				interaction: normalizeInteractionState(INITIAL_RUNTIME_STATE),
				usage: emptyUsagePair(),
			};
			current.usage = {
				...current.usage,
				[kind]: addUsageStats(current.usage[kind], usage),
			};
			this.inMemory.set(context.sessionId, current);
			return;
		}

		await this.trackWrite(async () => {
			if (this.closing) return;
			await this.ensureMigrated(context, true);
			if (this.closing) return;
			await this.usageLedger.record(context, kind, usage);
			if (this.closing) return;
			try { await this.onRecordedUsage?.(context, kind, usage); }
			catch (error) { console.error("[pi-prompt-suggester] 无法核对历史用量:", error instanceof Error ? error.message : String(error)); }
		});
	}

	public isArchiveBusy(): boolean { return this.pendingWrites.size > 0 || this.migrationTasks.size > 0; }

	public shutdown(): Promise<void> {
		if (this.shutdownTask) return this.shutdownTask;
		this.closing = true;
		this.shutdownTask = (async () => {
			while (this.pendingWrites.size > 0 || this.migrationTasks.size > 0) {
				await Promise.allSettled([...this.pendingWrites, ...this.migrationTasks.values()]);
			}
		})();
		return this.shutdownTask;
	}

	private async trackWrite(run: () => Promise<void>): Promise<void> {
		const task = run();
		const tracked = task.then(() => undefined, () => undefined);
		this.pendingWrites.add(tracked);
		try {
			await task;
		} finally {
			this.pendingWrites.delete(tracked);
			this.onArchiveIdle?.();
		}
	}

	private async pruneInteractionSnapshots(interactionDir: string, currentKey: string): Promise<void> {
		let entries: string[];
		try {
			entries = (await fs.readdir(interactionDir)).filter((name: string) => name.endsWith(".json"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		if (entries.length <= MAX_INTERACTION_SNAPSHOTS) return;

		const alwaysKeep = new Set([`${normalizeSessionKey(currentKey)}.json`, `${ROOT_STATE_KEY}.json`]);
		const branchTips = collectBranchTipFilenames(this.getSessionManager());
		const candidates: Array<{ name: string; isBranchTip: boolean; mtimeMs: number }> = [];
		let keptCount = 0;

		for (const name of entries) {
			if (alwaysKeep.has(name)) {
				keptCount += 1;
				continue;
			}
			try {
				const stat = await fs.stat(path.join(interactionDir, name));
				candidates.push({ name, isBranchTip: branchTips.has(name), mtimeMs: stat.mtimeMs });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}

		const remainingBudget = Math.max(0, MAX_INTERACTION_SNAPSHOTS - keptCount);
		if (candidates.length <= remainingBudget) return;
		candidates.sort((left, right) => {
			if (left.isBranchTip !== right.isBranchTip) return left.isBranchTip ? -1 : 1;
			if (left.mtimeMs !== right.mtimeMs) return right.mtimeMs - left.mtimeMs;
			return right.name.localeCompare(left.name);
		});

		for (const stale of candidates.slice(remainingBudget)) {
			await fs.unlink(path.join(interactionDir, stale.name)).catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
			});
		}
	}

	private getStorageContext(): SessionStorageContext | undefined {
		const sessionManager = this.getSessionManager();
		return sessionManager ? createSessionStorageContext(this.cwd, sessionManager, this.projectStorageDir) : undefined;
	}

	private async loadInteractionState(context: SessionStorageContext): Promise<PersistedInteractionState> {
		for (const key of context.lookupKeys) {
			const state = await readJsonIfExists<PersistedInteractionState>(stateFilePath(context.interactionDir!, key));
			if (state) return normalizeInteractionState(state);
		}
		return normalizeInteractionState(INITIAL_RUNTIME_STATE);
	}

	private async ensureMigrated(context: SessionStorageContext, createIfAbsent: boolean): Promise<void> {
		await ensureSessionMigration({
			context,
			cwd: this.cwd,
			getSessionManager: this.getSessionManager,
			migrationTasks: this.migrationTasks,
			createIfAbsent,
			onFinished: this.onArchiveIdle,
		});
	}
}
