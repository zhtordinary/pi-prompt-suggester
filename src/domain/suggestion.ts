import type { SeedKeyFileCategory } from "./seed.js";

export type TurnStatus = "success" | "error" | "aborted";
export type SuggestionStrategy = "compact" | "transcript-steering";
export type SuggestionGenerationStatus = "generating" | "failed" | "aborted";

export type NoSuggestionReason =
	| "explicit_no_suggestion"
	| "provider_incompatible"
	| "request_error"
	| "aborted"
	| "thinking_only_truncated"
	| "thinking_only_stopped"
	| "empty_content";

export interface ModelResponseDiagnostics {
	provider?: string;
	model?: string;
	responseModel?: string;
	providerApi?: string;
	stopReason?: string;
	rawStopReason?: string;
	errorMessage?: string;
	contentBlockTypes: string[];
	textBlockCount: number;
	textChars: number;
	thinkingBlockCount: number;
	thinkingChars: number;
	toolCallBlockCount: number;
}

export interface ConversationTurn {
	userText: string;
	assistantText: string;
}

export interface RelevantKeyFile {
	path: string;
	category: SeedKeyFileCategory;
	whyImportant: string;
	score: number;
	matchReasons: string[];
}

export interface SuggestionContextSummary {
	capturedAt: string;
	turnId: string;
	turnStatus: TurnStatus;
	outcome: "generated" | "no_suggestion" | "suppressed_repeated_rejected" | "fast_path_continue";
	requestedStrategy: SuggestionStrategy;
	strategy: SuggestionStrategy;
	fallbackReason?: string;
	noSuggestionReason?: NoSuggestionReason;
	suggestionPreview?: string;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	latencyMs?: number;
	promptChars?: number;
	layer1: {
		currentUserPromptPreview?: string;
		currentUserPromptChars: number;
		latestAssistantTurnPreview?: string;
		latestAssistantTurnChars: number;
		unresolvedQuestions: string[];
		toolSignalsCount: number;
		toolSignals: string[];
		touchedFiles: string[];
		hasAbortContext: boolean;
	};
	layer2: {
		recentTurnsCount: number;
		recentTurnsPreview: Array<{ userPreview: string; assistantPreview: string }>;
		earlierUserPromptsCount: number;
		earlierUserPromptsPreview: string[];
		recentChangedCount: number;
		hasCustomInstruction: boolean;
	};
	layer3: {
		hasSeed: boolean;
		seedGeneratedAt?: string;
		seedSourceCommit?: string;
		backgroundChars: number;
		totalSeedKeyFiles: number;
		selectedKeyFiles: Array<{
			path: string;
			category: SeedKeyFileCategory;
			score: number;
			matchReasons: string[];
		}>;
		omittedSeedOpenQuestionsCount: number;
	};
	diagnostics?: ModelResponseDiagnostics;
	reasoningTokens?: number;
}

export interface SuggestionUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costTotal: number;
	reasoningTokens?: number;
	accounting?: { sessionId: string; sessionFile?: string; eventIds: string[] };
}

export interface SuggestionMetadata {
	requestedStrategy: SuggestionStrategy;
	strategy: SuggestionStrategy;
	variantName?: string;
	sampledOut?: boolean;
	fallbackReason?: string;
	noSuggestionReason?: NoSuggestionReason;
	responseDiagnostics?: ModelResponseDiagnostics;
	transcriptMessageCount?: number;
	transcriptCharCount?: number;
	contextUsagePercent?: number;
	latencyMs?: number;
}

export interface TurnContext {
	turnId: string;
	sourceLeafId: string;
	assistantText: string;
	assistantUsage?: SuggestionUsage;
	status: TurnStatus;
	occurredAt: string;
	recentUserPrompts: string[];
	recentTurns?: ConversationTurn[];
	earlierUserPrompts?: string[];
	currentUserPrompt?: string;
	toolSignals: string[];
	touchedFiles: string[];
	recentTouchedFiles?: string[];
	unresolvedQuestions: string[];
	abortContextNote?: string;
}

export interface PromptSuggestion {
	kind: "suggestion";
	text: string;
	usage?: SuggestionUsage;
	metadata?: SuggestionMetadata;
	contextSummary?: SuggestionContextSummary;
}

export interface NoSuggestion {
	kind: "no_suggestion";
	text: string;
	usage?: SuggestionUsage;
	metadata?: SuggestionMetadata;
	contextSummary?: SuggestionContextSummary;
}

export type SuggestionResult = PromptSuggestion | NoSuggestion;
