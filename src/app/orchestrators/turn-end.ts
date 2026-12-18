import type { PromptSuggesterConfig } from "../../config/types.js";
import type { NoSuggestionReason, SuggestionContextSummary, SuggestionGenerationStatus, SuggestionResult, TurnContext } from "../../domain/suggestion.js";
import { addUsageStats } from "../../domain/usage.js";
import type { SuggestionUsageStats } from "../../domain/state.js";
import type { SuggesterVariantStore } from "../../infra/pi/suggester-variant-store.js";
import type { Logger } from "../ports/logger.js";
import type { SeedStore } from "../ports/seed-store.js";
import type { StateStore } from "../ports/state-store.js";
import { buildSuggestionContextSummary, sanitizeSummaryPreview } from "../services/prompt-context-builder.js";
import type { SuggestionEngine } from "../services/suggestion-engine.js";
import type { StalenessChecker } from "../services/staleness-checker.js";
import type { ReseedRunner } from "./reseed-runner.js";

export interface SuggestionSink {
	showSuggestion(text: string, options?: { restore?: boolean; generationId?: number }): Promise<void>;
	clearSuggestion(options?: { generationId?: number }): Promise<void>;
	setGenerationStatus?: (status: SuggestionGenerationStatus | undefined, generationId?: number) => Promise<void>;
	setUsage(usage: { suggester: SuggestionUsageStats; seeder: SuggestionUsageStats }): Promise<void>;
}

export interface TurnEndOrchestratorDeps {
	config: PromptSuggesterConfig;
	seedStore: SeedStore;
	stateStore: StateStore;
	stalenessChecker: StalenessChecker;
	reseedRunner: ReseedRunner;
	suggestionEngine: SuggestionEngine;
	suggestionSink: SuggestionSink;
	logger: Logger;
	checkForStaleness: boolean;
	variantStore?: SuggesterVariantStore;
	onContextSummary?: (summary: SuggestionContextSummary, generationId?: number) => void;
	isGenerationCurrent?: (generationId?: number) => boolean;
}

function normalizeSuggestionForComparison(value: string): string {
	return value.replace(/\s+/g, " ").trim().toLowerCase();
}

function generationStatusForNoSuggestion(reason: NoSuggestionReason | undefined): SuggestionGenerationStatus | undefined {
	if (reason === "aborted") return "aborted";
	if (reason === "request_error" || reason === "provider_incompatible" || reason === "thinking_only_truncated" || reason === "thinking_only_stopped") {
		return "failed";
	}
	return undefined;
}

export class TurnEndOrchestrator {
	public constructor(private readonly deps: TurnEndOrchestratorDeps) {}

	private isCurrentGeneration(generationId?: number): boolean {
		return this.deps.isGenerationCurrent ? this.deps.isGenerationCurrent(generationId) : true;
	}

	public async handle(turn: TurnContext, generationId?: number): Promise<void> {
		this.deps.logger.info("suggestion.turn.received", {
			turnId: turn.turnId,
			status: turn.status,
			generationId,
			assistantCacheReadTokens: turn.assistantUsage?.cacheReadTokens,
			assistantCacheWriteTokens: turn.assistantUsage?.cacheWriteTokens,
		});

		if (!this.isCurrentGeneration(generationId)) return;
		await this.deps.suggestionSink.setGenerationStatus?.("generating", generationId);
		const [seed, state] = await Promise.all([this.deps.seedStore.load(), this.deps.stateStore.load()]);
		const activeVariantName = this.deps.variantStore?.getActiveVariantName() ?? "default";
		if (state.pendingNextTurnObservation && turn.assistantUsage) {
			this.deps.logger.info("suggestion.next_turn.cache_observed", {
				suggestionTurnId: state.pendingNextTurnObservation.suggestionTurnId,
				suggestionShownAt: state.pendingNextTurnObservation.suggestionShownAt,
				userPromptSubmittedAt: state.pendingNextTurnObservation.userPromptSubmittedAt,
				nextAssistantTurnId: turn.turnId,
				variantName: state.pendingNextTurnObservation.variantName,
				strategy: state.pendingNextTurnObservation.strategy,
				requestedStrategy: state.pendingNextTurnObservation.requestedStrategy,
				inputTokens: turn.assistantUsage.inputTokens,
				outputTokens: turn.assistantUsage.outputTokens,
				cacheReadTokens: turn.assistantUsage.cacheReadTokens,
				cacheWriteTokens: turn.assistantUsage.cacheWriteTokens,
				totalTokens: turn.assistantUsage.totalTokens,
				cost: turn.assistantUsage.costTotal,
			});
		}

		let turnsSinceLastStalenessCheck = state.turnsSinceLastStalenessCheck;
		if (this.deps.checkForStaleness && this.deps.config.reseed.checkAfterEveryTurn) {
			const interval = this.deps.config.reseed.turnCheckInterval;
			if (interval > 0) {
				turnsSinceLastStalenessCheck += 1;
				if (turnsSinceLastStalenessCheck >= interval) {
					const staleness = await this.deps.stalenessChecker.check(seed);
					this.deps.logger.debug("stale.check.completed", {
						stale: staleness.stale,
						reason: staleness.trigger?.reason,
						via: "turn_interval",
						interval,
					});
					turnsSinceLastStalenessCheck = 0;
					if (staleness.stale && staleness.trigger) {
						void this.deps.reseedRunner.trigger(staleness.trigger);
					}
				}
			} else {
				turnsSinceLastStalenessCheck = 0;
			}
		} else {
			turnsSinceLastStalenessCheck = 0;
		}
		const steering = {
			recentChanged: state.steeringHistory.filter((event) => event.classification === "changed_course").reverse(),
		};
		if (!this.isCurrentGeneration(generationId)) return;
		const effectiveConfig = this.deps.variantStore?.getEffectiveConfig(this.deps.config) ?? this.deps.config;
		const startedAt = Date.now();
		let suggestion: SuggestionResult;
		try {
			suggestion = await this.deps.suggestionEngine.suggest(
				turn,
				seed,
				steering,
				{
					modelRef:
						effectiveConfig.inference.suggesterModel === "session-default"
							? undefined
							: effectiveConfig.inference.suggesterModel,
					thinkingLevel: effectiveConfig.inference.suggesterThinking,
					responseSpeed: effectiveConfig.inference.suggesterResponseSpeed,
					maxRetries: effectiveConfig.inference.suggesterMaxRetries,
				},
				effectiveConfig,
			);
		} catch (error) {
			await this.deps.suggestionSink.setGenerationStatus?.("failed", generationId);
			throw error;
		}
		const latencyMs = Date.now() - startedAt;
		const metadata = {
			...suggestion.metadata,
			displayMode: this.deps.config.suggestion.displayMode,
			variantName: activeVariantName,
			latencyMs,
		};
		const nextUsage = suggestion.usage ? addUsageStats(state.suggestionUsage, suggestion.usage) : state.suggestionUsage;
		if (suggestion.usage) {
			await this.deps.stateStore.recordUsage("suggester", suggestion.usage);
		}
		const requestedStrategy = metadata.requestedStrategy ?? effectiveConfig.suggestion.strategy;
		const actualStrategy = metadata.strategy ?? "compact";
		const baseSummary = suggestion.contextSummary ?? buildSuggestionContextSummary({
			turn,
			seed,
			steering,
			config: effectiveConfig,
			requestedStrategy,
			strategy: actualStrategy,
		});
		const finalizeSummary = (
			outcome: SuggestionContextSummary["outcome"],
			suggestionPreview?: string,
		): SuggestionContextSummary => ({
			...baseSummary,
			outcome,
			requestedStrategy,
			strategy: actualStrategy,
			fallbackReason: metadata.fallbackReason,
			noSuggestionReason: metadata.noSuggestionReason,
			suggestionPreview: sanitizeSummaryPreview(suggestionPreview, 140),
			provider: metadata.responseDiagnostics?.provider,
			model: metadata.responseDiagnostics?.model ?? effectiveConfig.inference.suggesterModel,
			thinkingLevel: effectiveConfig.inference.suggesterThinking,
			latencyMs,
			diagnostics: metadata.responseDiagnostics,
			reasoningTokens: suggestion.usage?.reasoningTokens,
		});
		const telemetryMeta = {
			promptChars: baseSummary.promptChars,
			recentTurnsCount: baseSummary.layer2.recentTurnsCount,
			earlierUserPromptsCount: baseSummary.layer2.earlierUserPromptsCount,
			selectedKeyFiles: baseSummary.layer3.selectedKeyFiles.map((file) => file.path),
			totalSeedKeyFiles: baseSummary.layer3.totalSeedKeyFiles,
			omittedSeedOpenQuestionsCount: baseSummary.layer3.omittedSeedOpenQuestionsCount,
		};

		if (suggestion.kind === "no_suggestion") {
			this.deps.onContextSummary?.(finalizeSummary("no_suggestion"), generationId);
			this.deps.logger.info("suggestion.none", {
				turnId: turn.turnId,
				displayMode: metadata.displayMode,
				status: turn.status,
				variantName: activeVariantName,
				requestedStrategy: metadata.requestedStrategy,
				strategy: metadata.strategy,
				fallbackReason: metadata.fallbackReason,
				sampledOut: metadata.sampledOut,
				noSuggestionReason: metadata.noSuggestionReason,
				responseDiagnostics: metadata.responseDiagnostics,
				reasoningTokens: suggestion.usage?.reasoningTokens,
				...telemetryMeta,
				latencyMs,
				inputTokens: suggestion.usage?.inputTokens,
				outputTokens: suggestion.usage?.outputTokens,
				cacheReadTokens: suggestion.usage?.cacheReadTokens,
				cacheWriteTokens: suggestion.usage?.cacheWriteTokens,
				totalTokens: suggestion.usage?.totalTokens,
				cost: suggestion.usage?.costTotal,
			});
			await this.deps.suggestionSink.clearSuggestion({ generationId });
			await this.deps.suggestionSink.setUsage({ suggester: nextUsage, seeder: state.seederUsage });
			await this.deps.suggestionSink.setGenerationStatus?.(generationStatusForNoSuggestion(metadata.noSuggestionReason), generationId);
			if (this.isCurrentGeneration(generationId)) {
				await this.deps.stateStore.save({
					...state,
					lastSuggestion: undefined,
					pendingNextTurnObservation: undefined,
					suggestionUsage: nextUsage,
					turnsSinceLastStalenessCheck,
				});
			}
			return;
		}

		const normalizedSuggestion = normalizeSuggestionForComparison(suggestion.text);
		const repeatedRejectedSuggestion = metadata.fallbackReason === "fast_path_continue"
			? undefined
			: state.steeringHistory.find(
				(event) =>
					event.classification === "changed_course" &&
					normalizeSuggestionForComparison(event.suggestedPrompt) === normalizedSuggestion,
			);
		if (repeatedRejectedSuggestion) {
			this.deps.onContextSummary?.(finalizeSummary("suppressed_repeated_rejected", suggestion.text), generationId);
			this.deps.logger.info("suggestion.suppressed.repeated_rejected", {
				turnId: turn.turnId,
				variantName: activeVariantName,
				requestedStrategy: metadata.requestedStrategy,
				strategy: metadata.strategy,
				...telemetryMeta,
				latencyMs,
				rejectedTurnId: repeatedRejectedSuggestion.turnId,
				suggestionChars: suggestion.text.length,
			});
			await this.deps.suggestionSink.clearSuggestion({ generationId });
			await this.deps.suggestionSink.setUsage({ suggester: nextUsage, seeder: state.seederUsage });
			await this.deps.suggestionSink.setGenerationStatus?.(undefined, generationId);
			if (this.isCurrentGeneration(generationId)) {
				await this.deps.stateStore.save({
					...state,
					lastSuggestion: undefined,
					pendingNextTurnObservation: undefined,
					suggestionUsage: nextUsage,
					turnsSinceLastStalenessCheck,
				});
			}
			return;
		}

		const generatedOutcome: SuggestionContextSummary["outcome"] =
			metadata.fallbackReason === "fast_path_continue" ? "fast_path_continue" : "generated";
		this.deps.onContextSummary?.(finalizeSummary(generatedOutcome, suggestion.text), generationId);
		await this.deps.suggestionSink.showSuggestion(suggestion.text, { generationId });
		await this.deps.suggestionSink.setUsage({ suggester: nextUsage, seeder: state.seederUsage });
		await this.deps.suggestionSink.setGenerationStatus?.(undefined, generationId);
		if (this.isCurrentGeneration(generationId)) {
			await this.deps.stateStore.save({
				...state,
				lastSuggestion: {
					text: suggestion.text,
					shownAt: turn.occurredAt,
					turnId: turn.turnId,
					sourceLeafId: turn.sourceLeafId,
					variantName: activeVariantName,
					strategy: metadata.strategy,
					requestedStrategy: metadata.requestedStrategy,
				},
				pendingNextTurnObservation: undefined,
				suggestionUsage: nextUsage,
				turnsSinceLastStalenessCheck,
			});
		}
		this.deps.logger.info("suggestion.generated", {
			turnId: turn.turnId,
			displayMode: metadata.displayMode,
			variantName: activeVariantName,
			requestedStrategy: metadata.requestedStrategy,
			strategy: metadata.strategy,
			fallbackReason: metadata.fallbackReason,
			sampledOut: metadata.sampledOut,
			noSuggestionReason: metadata.noSuggestionReason,
			responseDiagnostics: metadata.responseDiagnostics,
			reasoningTokens: suggestion.usage?.reasoningTokens,
			...telemetryMeta,
			transcriptMessageCount: metadata.transcriptMessageCount,
			transcriptCharCount: metadata.transcriptCharCount,
			contextUsagePercent: metadata.contextUsagePercent,
			latencyMs,
			suggestionChars: suggestion.text.length,
			inputTokens: suggestion.usage?.inputTokens,
			outputTokens: suggestion.usage?.outputTokens,
			cacheReadTokens: suggestion.usage?.cacheReadTokens,
			cacheWriteTokens: suggestion.usage?.cacheWriteTokens,
			totalTokens: suggestion.usage?.totalTokens,
			cost: suggestion.usage?.costTotal,
		});
	}
}
