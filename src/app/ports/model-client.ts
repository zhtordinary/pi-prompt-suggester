import type { InferenceDefault, ResponseSpeed, ThinkingLevel } from "../../config/types.js";
import type { SeedArtifact, SeedDraft, ReseedTrigger } from "../../domain/seed.js";
import type {
	ModelResponseDiagnostics,
	NoSuggestionReason,
	SuggestionUsage,
} from "../../domain/suggestion.js";
import type { SuggestionPromptContext } from "../services/prompt-context-builder.js";
import type { TranscriptSuggestionPromptContext } from "../services/transcript-prompt-context-builder.js";

export interface ModelInvocationSettings {
	modelRef?: string;
	thinkingLevel?: ThinkingLevel | InferenceDefault;
	responseSpeed?: ResponseSpeed;
	maxRetries?: number;
}

export type SuggestionModelContext = SuggestionPromptContext | TranscriptSuggestionPromptContext;

export interface SuggestionModelResponse {
	text: string;
	usage?: SuggestionUsage;
	noSuggestionReason?: NoSuggestionReason;
	diagnostics?: ModelResponseDiagnostics;
}

export interface ModelClient {
	generateSeed(input: {
		reseedTrigger: ReseedTrigger;
		previousSeed: SeedArtifact | null;
		settings?: ModelInvocationSettings;
		runId?: string;
		signal?: AbortSignal;
	}): Promise<{ seed: SeedDraft; usage?: SuggestionUsage }>;

	generateSuggestion(
		context: SuggestionModelContext,
		settings?: ModelInvocationSettings,
	): Promise<SuggestionModelResponse>;
}
