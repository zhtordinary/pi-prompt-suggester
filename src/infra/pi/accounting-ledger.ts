import { randomUUID, createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeState, SuggestionUsageStats } from "../../domain/state.js";
import type { SuggestionUsage } from "../../domain/suggestion.js";
import type { SessionStorageContext } from "./session-state-types.js";
import { normalizeSessionKey } from "./session-storage-context.js";

export const EXTENSION_USAGE_ID = "pi-prompt-suggester";
export const EXTENSION_USAGE_ENTRY = "pi-extension-usage";

interface RuntimeContextProvider {
	getContext(): ExtensionContext | undefined;
}

interface StateReader {
	load(): Promise<RuntimeState>;
}

export interface RawModelUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cacheWrite1h?: number;
	reasoning?: number;
	totalTokens?: number;
}

export interface ModelUsageEvent {
	version: 1;
	extensionId: string;
	kind: "suggester" | "seeder";
	status: "started" | "settled" | "not_sent" | "unknown";
	reason?: "shutdown" | "aborted" | "request_failed";
	provider: string;
	model: string;
	serviceTier?: string;
	serviceTierSource?: "response";
	timestamp: string;
	usageEvent: { version: 1; id: string; relation: "origin" };
	usage: RawModelUsage & { usageAvailable: boolean };
}

interface AggregateCoverage {
	version: 1;
	extensionId: string;
	type: "aggregate_coverage";
	id: string;
	kind: "suggester" | "seeder";
	eventIds: string[];
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number };
}

interface PendingCall {
	manager: ExtensionContext["sessionManager"];
	sessionId: string;
	sessionFile: string | undefined;
	journal?: string;
	event: ModelUsageEvent;
	controller: AbortController;
	signal: AbortSignal;
	abortReason?: "shutdown" | "aborted";
	status: ModelUsageEvent["status"];
	writes: Promise<void>;
}

function validCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function legacyUsage(state: RuntimeState) {
	const fields = ["calls", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "totalTokens"] as const;
	const rows: SuggestionUsageStats[] = [state.suggestionUsage, state.seederUsage];
	if (rows.some((row) => fields.some((field) => !validCount(row[field])))) return { incomplete: true };
	return {
		calls: rows.reduce((sum, row) => sum + row.calls, 0),
		input: rows.reduce((sum, row) => sum + row.inputTokens, 0),
		output: rows.reduce((sum, row) => sum + row.outputTokens, 0),
		cacheRead: rows.reduce((sum, row) => sum + row.cacheReadTokens, 0),
		cacheWrite: rows.reduce((sum, row) => sum + row.cacheWriteTokens, 0),
		totalTokens: rows.reduce((sum, row) => sum + row.totalTokens, 0),
	};
}

function normalizedUsage(value: RawModelUsage | undefined): RawModelUsage & { usageAvailable: boolean } {
	const required = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
	const valid = !!value && required.every((field) => validCount(value[field]))
		&& (value.totalTokens ?? 0) > 0 && (value.input! + value.output! + value.cacheRead! + value.cacheWrite!) > 0
		&& ["cacheWrite1h", "reasoning"].every((field) => value[field as keyof RawModelUsage] === undefined || validCount(value[field as keyof RawModelUsage]));
	return {
		...(valid ? {
			input: value!.input!, output: value!.output!, cacheRead: value!.cacheRead!, cacheWrite: value!.cacheWrite!, totalTokens: value!.totalTokens!,
			...(value!.cacheWrite1h !== undefined ? { cacheWrite1h: value!.cacheWrite1h } : {}),
			...(value!.reasoning !== undefined ? { reasoning: value!.reasoning } : {}),
		} : {}),
		usageAvailable: valid,
	};
}

export class ExtensionAccountingLedger {
	private readonly starting = new Set<Promise<PendingCall>>();
	private readonly inFlight = new Set<PendingCall>();
	private readonly pendingCoverage = new Set<Promise<void>>();
	private readonly unknownArchiveCalls = new Map<string, string>();
	private archiveHeld = false;
	private closing = false;
	private shutdownCompleted = false;
	private shutdownTask: Promise<void> | undefined;

	public constructor(
		private readonly pi: Pick<ExtensionAPI, "appendEntry">,
		private readonly runtime: RuntimeContextProvider,
		private readonly state: StateReader,
		private readonly agentDir: string = getAgentDir(),
		private readonly onArchiveIdle?: () => void,
	) {}

	private sameSession(manager: ExtensionContext["sessionManager"], sessionId: string, sessionFile: string | undefined): boolean {
		try {
			const current = this.runtime.getContext();
			return !!current && current.sessionManager === manager
				&& current.sessionManager.getSessionId() === sessionId && current.sessionManager.getSessionFile() === sessionFile;
		} catch { return false; }
	}

	private async sessionDirectory(sessionId: string): Promise<string> {
		const agent = await fs.realpath(this.agentDir);
		const root = path.join(agent, "session-extension-usage");
		const dir = path.join(root, createHash("sha256").update(sessionId).digest("hex"));
		for (const candidate of [root, dir]) {
			try { await fs.mkdir(candidate, { mode: 0o700 }); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			const info = await fs.lstat(candidate);
			if (!info.isDirectory() || info.isSymbolicLink() || await fs.realpath(candidate) !== candidate) {
				throw new Error("Extension accounting directory must be physical");
			}
		}
		return dir;
	}

	private async ensureBoundary(manager: ExtensionContext["sessionManager"], sessionId: string, sessionFile: string, dir: string): Promise<void> {
		const boundary = path.join(dir, `${EXTENSION_USAGE_ID}.legacy.json`);
		try {
			const info = await fs.lstat(boundary);
			if (!info.isFile() || info.isSymbolicLink()) throw new Error("Extension accounting boundary must be a regular file");
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (!this.sameSession(manager, sessionId, sessionFile)) throw new Error("Session changed before accounting initialization");
		const state = await this.state.load();
		if (!this.sameSession(manager, sessionId, sessionFile)) throw new Error("Session changed during accounting initialization");
		const temp = path.join(dir, `.${EXTENSION_USAGE_ID}.${randomUUID()}.tmp`);
		try {
			await fs.writeFile(temp, `${JSON.stringify({ version: 1, extensionId: EXTENSION_USAGE_ID, legacy: legacyUsage(state),
				legacyLocator: { layout: "project-session-v1", directory: "prompt-suggester", customType: "suggester-usage", stats: ["suggestionUsage", "seederUsage"] } })}\n`, { flag: "wx", mode: 0o600 });
			try { await fs.link(temp, boundary); } catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		} finally {
			await fs.unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
		}
	}

	private async append(journal: string, event: ModelUsageEvent | AggregateCoverage): Promise<void> {
		const file = await fs.open(journal, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1) throw new Error("Extension accounting journal must be a single-link regular file");
			const data = Buffer.from(`${JSON.stringify(event)}\n`);
			const { bytesWritten } = await file.write(data, 0, data.length);
			if (bytesWritten !== data.length) throw new Error("Incomplete extension accounting write");
		} finally { await file.close(); }
	}

	public async begin(ctx: ExtensionContext, kind: "suggester" | "seeder", provider: string, model: string): Promise<PendingCall> {
		if (this.closing) throw new Error("Extension accounting is shutting down");
		if (this.archiveHeld && this.hasUnknownArchiveCall(ctx.sessionManager.getSessionId())) throw Object.assign(new Error("Unknown paid result requires review"), { name: "AbortError" });
		const starting = this.beginCall(ctx, kind, provider, model);
		this.starting.add(starting);
		try { return await starting; } finally { this.starting.delete(starting); this.onArchiveIdle?.(); }
	}

	private async beginCall(ctx: ExtensionContext, kind: "suggester" | "seeder", provider: string, model: string): Promise<PendingCall> {
		const manager = ctx.sessionManager;
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile();
		const event: ModelUsageEvent = { version: 1, extensionId: EXTENSION_USAGE_ID, kind, status: "started", provider, model,
			timestamp: new Date().toISOString(), usageEvent: { version: 1, id: randomUUID(), relation: "origin" }, usage: { usageAvailable: false } };
		if (!this.sameSession(manager, sessionId, sessionFile)) throw new Error("Session changed before model accounting");
		const controller = new AbortController();
		const call: PendingCall = { manager, sessionId, sessionFile, event, controller, signal: controller.signal, status: "started", writes: Promise.resolve() };
		if (sessionFile) {
			const dir = await this.sessionDirectory(sessionId);
			await this.ensureBoundary(manager, sessionId, sessionFile, dir);
			if (this.closing) throw new Error("Extension accounting is shutting down");
			if (!this.sameSession(manager, sessionId, sessionFile)) throw new Error("Session changed before model request");
			const journal = path.join(dir, `${EXTENSION_USAGE_ID}.jsonl`);
			call.journal = journal;
			await this.append(journal, event);
		}
		this.inFlight.add(call);
		if (this.closing || (this.archiveHeld && this.hasUnknownArchiveCall(sessionId))) {
			controller.abort();
			await this.finish(call, { notSent: true });
			if (this.closing) throw new Error("Extension accounting is shutting down");
			throw Object.assign(new Error("Unknown paid result requires review"), { name: "AbortError" });
		}
		return call;
	}

	public get isClosing(): boolean { return this.closing; }

	public setArchiveHeld(held: boolean): void { this.archiveHeld = held; }

	private hasUnknownArchiveCall(sessionId: string): boolean {
		return [...this.unknownArchiveCalls.values()].includes(sessionId);
	}

	public archiveWork(): { status: "ready" } | { status: "busy"; kind: "suggester" | "seeder"; workId: string } | { status: "blocked"; reason: string } {
		const sessionId = this.runtime.getContext()?.sessionManager.getSessionId();
		if (sessionId && this.hasUnknownArchiveCall(sessionId)) return { status: "blocked", reason: "background_request_result_unknown" };
		const call = this.inFlight.values().next().value as PendingCall | undefined;
		if (call) return { status: "busy", kind: call.event.kind, workId: call.event.usageEvent.id };
		if (this.starting.size || this.pendingCoverage.size) return { status: "busy", kind: "suggester", workId: "accounting-pending" };
		return { status: "ready" };
	}

	public abortInFlightForAbort(): void {
		for (const call of this.inFlight) {
			call.abortReason = "aborted";
			call.controller.abort();
		}
	}

	public abortInFlightForShutdown(): void {
		this.closing = true;
		for (const call of this.inFlight) {
			call.abortReason = "shutdown";
			call.controller.abort();
		}
	}

	public shutdown(): Promise<void> {
		if (this.shutdownTask) return this.shutdownTask;
		this.abortInFlightForShutdown();
		this.shutdownTask = (async () => {
			await Promise.allSettled([...this.starting]);
			const calls = [...this.inFlight];
			for (const call of calls) call.controller.abort();
			await Promise.all(calls.map((call) => this.finish(call, { unknown: true, reason: "shutdown" })));
			while (this.pendingCoverage.size > 0) {
				await Promise.allSettled([...this.pendingCoverage]);
			}
			this.shutdownCompleted = true;
		})();
		return this.shutdownTask;
	}

	public async recordCoverage(context: SessionStorageContext, kind: "suggester" | "seeder", usage: SuggestionUsage): Promise<void> {
		if (this.shutdownCompleted) return;
		const accounting = usage.accounting;
		if (!accounting || !context.persistent || normalizeSessionKey(accounting.sessionId) !== context.sessionId
			|| accounting.sessionFile !== context.sessionFile || accounting.eventIds.length === 0) return;
		const values = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.totalTokens];
		if (!values.every(validCount) || accounting.eventIds.some((id) => typeof id !== "string" || !id)
			|| new Set(accounting.eventIds).size !== accounting.eventIds.length) return;
		const task = (async () => {
			if (this.shutdownCompleted) return;
			const dir = await this.sessionDirectory(accounting.sessionId);
			if (this.shutdownCompleted) return;
			await this.append(path.join(dir, `${EXTENSION_USAGE_ID}.jsonl`), {
				version: 1, extensionId: EXTENSION_USAGE_ID,
				type: "aggregate_coverage", id: randomUUID(), kind, eventIds: accounting.eventIds,
				usage: { input: usage.inputTokens, output: usage.outputTokens, cacheRead: usage.cacheReadTokens,
					cacheWrite: usage.cacheWriteTokens, totalTokens: usage.totalTokens },
			});
		})();
		const tracked = task.then(() => undefined, () => undefined);
		this.pendingCoverage.add(tracked);
		try {
			await task;
		} finally {
			this.pendingCoverage.delete(tracked);
			this.onArchiveIdle?.();
		}
	}

	public async finish(call: PendingCall, result: { provider?: string; model?: string; serviceTier?: string; usage?: RawModelUsage; notSent?: boolean; unknown?: boolean; reason?: "shutdown" | "aborted" | "request_failed" }): Promise<void> {
		if (this.shutdownCompleted) {
			this.inFlight.delete(call);
			this.onArchiveIdle?.();
			return;
		}
		const write = call.writes.then(async () => {
			if (this.shutdownCompleted) {
				this.inFlight.delete(call);
				this.onArchiveIdle?.();
				return;
			}
			const status = result.notSent ? "not_sent" : result.unknown ? "unknown" : "settled";
			if (this.closing && status === "settled") {
				this.inFlight.delete(call);
				this.onArchiveIdle?.();
				return;
			}
			if (call.status === "settled" || call.status === "not_sent" || call.status === status) return;
			const reason = this.closing && status === "unknown" ? "shutdown" : result.reason;
			const event: ModelUsageEvent = { ...call.event, status,
				...(status === "unknown" && reason ? { reason } : {}),
				provider: result.provider?.trim() || call.event.provider, model: result.model?.trim() || call.event.model,
				...(result.serviceTier?.trim() ? { serviceTier: result.serviceTier.trim().toLowerCase(), serviceTierSource: "response" as const } : {}),
				usage: normalizedUsage(status === "settled" ? result.usage : undefined) };
			let error: unknown;
			if (call.journal) {
				try { await this.append(call.journal, event); } catch (cause) { error = cause; }
			}
			if (status === "settled" && this.sameSession(call.manager, call.sessionId, call.sessionFile)) {
				try { this.pi.appendEntry(EXTENSION_USAGE_ENTRY, { event }); } catch (cause) { error ??= cause; }
			}
			call.status = status;
			if (status === "unknown" || error) this.unknownArchiveCalls.set(call.event.usageEvent.id, call.sessionId);
			else this.unknownArchiveCalls.delete(call.event.usageEvent.id);
			this.inFlight.delete(call);
			this.onArchiveIdle?.();
			if (error) console.error("[pi-prompt-suggester] 无法完整记录模型用量:", error instanceof Error ? error.message : String(error));
		});
		call.writes = write.catch(() => {});
		await write;
	}
}
