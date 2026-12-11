import type { SuggestionUsage } from "./suggestion.js";
import type { SuggestionUsageStats } from "./state.js";

export function createEmptyUsage(): SuggestionUsage {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		costTotal: 0,
	};
}

export function emptyUsageStats(): SuggestionUsageStats {
	return {
		calls: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: 0,
		costTotal: 0,
	};
}

export function addUsageStats(current: SuggestionUsageStats, usage: SuggestionUsage): SuggestionUsageStats {
	return {
		calls: current.calls + 1,
		inputTokens: current.inputTokens + usage.inputTokens,
		outputTokens: current.outputTokens + usage.outputTokens,
		cacheReadTokens: current.cacheReadTokens + usage.cacheReadTokens,
		cacheWriteTokens: current.cacheWriteTokens + usage.cacheWriteTokens,
		totalTokens: current.totalTokens + usage.totalTokens,
		costTotal: current.costTotal + usage.costTotal,
		last: usage,
	};
}

export function accumulateUsage(current: SuggestionUsage, usage: SuggestionUsage | undefined): SuggestionUsage {
	if (!usage) return current;
	const empty = current.inputTokens === 0 && current.outputTokens === 0 && current.cacheReadTokens === 0 && current.cacheWriteTokens === 0 && current.totalTokens === 0;
	const accounting = current.accounting && usage.accounting
		&& current.accounting.sessionId === usage.accounting.sessionId && current.accounting.sessionFile === usage.accounting.sessionFile
		? { ...current.accounting, eventIds: [...current.accounting.eventIds, ...usage.accounting.eventIds] }
		: empty && !current.accounting ? usage.accounting : undefined;
	const reasoningTokens = current.reasoningTokens !== undefined || usage.reasoningTokens !== undefined
		? (current.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0)
		: undefined;
	return {
		inputTokens: current.inputTokens + usage.inputTokens,
		outputTokens: current.outputTokens + usage.outputTokens,
		cacheReadTokens: current.cacheReadTokens + usage.cacheReadTokens,
		cacheWriteTokens: current.cacheWriteTokens + usage.cacheWriteTokens,
		totalTokens: current.totalTokens + usage.totalTokens,
		costTotal: current.costTotal + usage.costTotal,
		...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
		...(accounting ? { accounting } : {}),
	};
}

export function cloneUsageStats(stats: SuggestionUsageStats): SuggestionUsageStats {
	return {
		calls: stats.calls,
		inputTokens: stats.inputTokens,
		outputTokens: stats.outputTokens,
		cacheReadTokens: stats.cacheReadTokens,
		cacheWriteTokens: stats.cacheWriteTokens,
		totalTokens: stats.totalTokens,
		costTotal: stats.costTotal,
		last: stats.last ? { ...stats.last } : undefined,
	};
}

export function normalizeUsageStats(raw: unknown, fallback: SuggestionUsageStats = emptyUsageStats()): SuggestionUsageStats {
	const usage = (raw ?? fallback) as Partial<SuggestionUsageStats>;
	return {
		calls: Number(usage.calls ?? 0),
		inputTokens: Number(usage.inputTokens ?? 0),
		outputTokens: Number(usage.outputTokens ?? 0),
		cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
		cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0),
		totalTokens: Number(usage.totalTokens ?? 0),
		costTotal: Number(usage.costTotal ?? 0),
		last: usage.last,
	};
}
