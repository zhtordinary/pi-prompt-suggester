import type { PromptSuggesterConfig } from "../../config/types.js";
import type { SeedArtifact } from "../../domain/seed.js";
import type {
	ModelResponseDiagnostics,
	NoSuggestionReason,
	SuggestionContextSummary,
	SuggestionMetadata,
	SuggestionResult,
	SuggestionUsage,
	TurnContext,
} from "../../domain/suggestion.js";
import type { ModelInvocationSettings, ModelClient, SuggestionModelResponse } from "../ports/model-client.js";
import type { SteeringSlice } from "../../domain/steering.js";
import { renderSuggestionPrompt } from "../../prompts/suggestion-template.js";
import { buildSuggestionContextSummary, type PromptContextBuilder } from "./prompt-context-builder.js";
import type { TranscriptPromptContextBuilder } from "./transcript-prompt-context-builder.js";

function normalizeSuggestion(value: string, maxChars: number): string {
	const normalizedLineEndings = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const trimmedTrailing = normalizedLineEndings
		.split("\n")
		.map((line) => line.trimEnd())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return trimmedTrailing.length > maxChars ? trimmedTrailing.slice(0, maxChars).trimEnd() : trimmedTrailing;
}

function stableSamplePercent(seed: string): number {
	let hash = 0;
	for (let i = 0; i < seed.length; i += 1) {
		hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
	}
	return hash % 100;
}

const NO_SUGGESTION_REASONS: NoSuggestionReason[] = [
	"explicit_no_suggestion",
	"provider_incompatible",
	"request_error",
	"aborted",
	"thinking_only_truncated",
	"thinking_only_stopped",
	"empty_content",
];

function isNoSuggestionReason(value: unknown): value is NoSuggestionReason {
	return typeof value === "string" && NO_SUGGESTION_REASONS.includes(value as NoSuggestionReason);
}

function sanitizeErrorMessage(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	let message = String(value)
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
		.replace(/((?:api[-_ ]?key|authorization|token|password|secret)\s*[:=]\s*)(?!(?:Bearer)\b)["']?[^,\s"']+/gi, "$1[redacted]")
		.replace(/([?&](?:api[_-]?key|token|access_token)=)[^&\s]+/gi, "$1[redacted]")
		.replace(/((?:prompt|messages?|request(?: body)?|input)\s*[:=]\s*)[^\n]*/gi, "$1[redacted]")
		.replace(/\s+/g, " ")
		.trim();
	if (message.length > 500) message = `${message.slice(0, 499)}…`;
	return message || undefined;
}

function isAbortedError(error: unknown): boolean {
	const candidate = error as { name?: unknown; message?: unknown };
	return candidate?.name === "AbortError" || /\b(?:abort|aborted|shutdown)\b/i.test(String(candidate?.message ?? error));
}

function isProviderIncompatibleError(error: unknown): boolean {
	const candidate = error as { name?: unknown; noSuggestionReason?: unknown; message?: unknown };
	if (candidate?.noSuggestionReason === "provider_incompatible" || candidate?.name === "UnsupportedProviderError") return true;
	return /unsupported provider|not directly compatible|no api provider registered/i.test(String(candidate?.message ?? error));
}

function diagnosticsFromError(error: unknown, reason: NoSuggestionReason): ModelResponseDiagnostics {
	const candidate = error as { diagnostics?: unknown; provider?: unknown; model?: unknown; providerApi?: unknown };
	if (candidate?.diagnostics && typeof candidate.diagnostics === "object") {
		return candidate.diagnostics as ModelResponseDiagnostics;
	}
	return {
		provider: typeof candidate?.provider === "string" ? candidate.provider : undefined,
		model: typeof candidate?.model === "string" ? candidate.model : undefined,
		providerApi: typeof candidate?.providerApi === "string" ? candidate.providerApi : undefined,
		stopReason: reason === "aborted" ? "aborted" : reason === "request_error" ? "error" : undefined,
		errorMessage: sanitizeErrorMessage((error as { message?: unknown })?.message ?? error),
		contentBlockTypes: [],
		textBlockCount: 0,
		textChars: 0,
		thinkingBlockCount: 0,
		thinkingChars: 0,
		toolCallBlockCount: 0,
	};
}

function classifyThrownError(error: unknown): NoSuggestionReason {
	const candidate = error as { noSuggestionReason?: unknown };
	if (isNoSuggestionReason(candidate?.noSuggestionReason)) return candidate.noSuggestionReason;
	if (isAbortedError(error)) return "aborted";
	if (isProviderIncompatibleError(error)) return "provider_incompatible";
	return "request_error";
}

function classifyEmptyResponse(
	result: SuggestionModelResponse,
	normalized: string,
	noSuggestionToken: string,
): NoSuggestionReason {
	if (isNoSuggestionReason(result.noSuggestionReason)) return result.noSuggestionReason;
	const diagnostics = result.diagnostics;
	if (diagnostics?.providerApi && diagnostics.stopReason === "unsupported") return "provider_incompatible";
	if (diagnostics?.stopReason === "aborted") return "aborted";
	if (diagnostics?.stopReason === "error") return "request_error";
	if (normalized === noSuggestionToken) return "explicit_no_suggestion";
	if ((diagnostics?.thinkingBlockCount ?? 0) > 0 && diagnostics?.stopReason === "length") return "thinking_only_truncated";
	if ((diagnostics?.thinkingBlockCount ?? 0) > 0) return "thinking_only_stopped";
	return "empty_content";
}

interface GeneratedSuggestion {
	text: string;
	usage?: SuggestionUsage;
	noSuggestionReason?: NoSuggestionReason;
	diagnostics?: ModelResponseDiagnostics;
	metadata: SuggestionMetadata;
	contextSummary: SuggestionContextSummary;
}

export interface SuggestionEngineDeps {
	config: PromptSuggesterConfig;
	modelClient: ModelClient;
	promptContextBuilder: PromptContextBuilder;
	transcriptPromptContextBuilder?: TranscriptPromptContextBuilder;
}

export class SuggestionEngine {
	public constructor(private readonly deps: SuggestionEngineDeps) {}

	public async suggest(
		turn: TurnContext,
		seed: SeedArtifact | null,
		steering: SteeringSlice,
		settings?: ModelInvocationSettings,
		overrideConfig?: PromptSuggesterConfig,
	): Promise<SuggestionResult> {
		const config = overrideConfig ?? this.deps.config;
		if (config.suggestion.fastPathContinueOnError && turn.status !== "success") {
			return {
				kind: "suggestion",
				text: "continue",
				metadata: {
					requestedStrategy: config.suggestion.strategy,
					strategy: "compact",
					fallbackReason: "fast_path_continue",
				},
				contextSummary: buildSuggestionContextSummary({
					turn,
					seed,
					steering,
					config,
					requestedStrategy: config.suggestion.strategy,
					strategy: "compact",
				}),
			};
		}

		let raw: GeneratedSuggestion;
		try {
			raw = await this.generateWithBestAvailableStrategy(turn, seed, steering, settings, config);
		} catch (error) {
			const noSuggestionReason = classifyThrownError(error);
			const strategy = config.suggestion.strategy === "transcript-steering" && this.deps.transcriptPromptContextBuilder
				? "transcript-steering"
				: "compact";
			return {
				kind: "no_suggestion",
				text: config.suggestion.noSuggestionToken,
				metadata: {
					requestedStrategy: config.suggestion.strategy,
					strategy,
					noSuggestionReason,
					responseDiagnostics: diagnosticsFromError(error, noSuggestionReason),
				},
				contextSummary: buildSuggestionContextSummary({
					turn,
					seed,
					steering,
					config,
					requestedStrategy: config.suggestion.strategy,
					strategy,
				}),
			};
		}

		const normalized = normalizeSuggestion(raw.text, config.suggestion.maxSuggestionChars);
		const hasNoSuggestion = raw.noSuggestionReason !== undefined || !normalized || normalized === config.suggestion.noSuggestionToken;
		if (hasNoSuggestion) {
			const noSuggestionReason = classifyEmptyResponse(
				raw,
				normalized,
				config.suggestion.noSuggestionToken,
			);
			return {
				kind: "no_suggestion",
				text: config.suggestion.noSuggestionToken,
				usage: raw.usage,
				metadata: {
					...raw.metadata,
					noSuggestionReason,
					...(raw.diagnostics ? { responseDiagnostics: raw.diagnostics } : {}),
				},
				contextSummary: raw.contextSummary,
			};
		}

		return {
			kind: "suggestion",
			text: normalized,
			usage: raw.usage,
			metadata: {
				...raw.metadata,
				...(raw.diagnostics ? { responseDiagnostics: raw.diagnostics } : {}),
			},
			contextSummary: raw.contextSummary,
		};
	}

	private async generateWithBestAvailableStrategy(
		turn: TurnContext,
		seed: SeedArtifact | null,
		steering: SteeringSlice,
		settings: ModelInvocationSettings | undefined,
		config: PromptSuggesterConfig,
	): Promise<GeneratedSuggestion> {
		const requestedStrategy = config.suggestion.strategy;
		if (requestedStrategy === "transcript-steering" && this.deps.transcriptPromptContextBuilder) {
			const sampledOut =
				config.suggestion.transcriptRolloutPercent < 100 &&
				stableSamplePercent(turn.turnId || turn.sourceLeafId) >= config.suggestion.transcriptRolloutPercent;
			if (sampledOut) {
				return await this.generateCompactSuggestion(turn, seed, steering, settings, config, {
					requestedStrategy,
					sampledOut: true,
					fallbackReason: "transcript_rollout_skip",
				});
			}

			try {
				const transcriptContext = this.deps.transcriptPromptContextBuilder.build(seed, steering, config);
				const overContextLimit =
					typeof transcriptContext.contextUsagePercent === "number" &&
					transcriptContext.contextUsagePercent > config.suggestion.transcriptMaxContextPercent;
				if (overContextLimit) {
					return await this.generateCompactSuggestion(turn, seed, steering, settings, config, {
						requestedStrategy,
						fallbackReason: "transcript_context_limit",
						contextUsagePercent: transcriptContext.contextUsagePercent,
						transcriptMessageCount: transcriptContext.transcriptMessageCount,
						transcriptCharCount: transcriptContext.transcriptCharCount,
					});
				}
				const result = await this.deps.modelClient.generateSuggestion(transcriptContext, settings);
				return {
					text: result.text,
					usage: result.usage,
					noSuggestionReason: result.noSuggestionReason,
					diagnostics: result.diagnostics,
					metadata: {
						requestedStrategy,
						strategy: "transcript-steering",
						contextUsagePercent: transcriptContext.contextUsagePercent,
						transcriptMessageCount: transcriptContext.transcriptMessageCount,
						transcriptCharCount: transcriptContext.transcriptCharCount,
					},
					contextSummary: buildSuggestionContextSummary({
						turn,
						seed,
						steering,
						config,
						promptChars: transcriptContext.transcriptCharCount,
						requestedStrategy,
						strategy: "transcript-steering",
					}),
				};
			} catch (error) {
				if (isAbortedError(error)) throw error;
				return await this.generateCompactSuggestion(turn, seed, steering, settings, config, {
					requestedStrategy,
					fallbackReason: "transcript_error",
				});
			}
		}

		return await this.generateCompactSuggestion(turn, seed, steering, settings, config, {
			requestedStrategy,
		});
	}

	private async generateCompactSuggestion(
		turn: TurnContext,
		seed: SeedArtifact | null,
		steering: SteeringSlice,
		settings: ModelInvocationSettings | undefined,
		config: PromptSuggesterConfig,
		metadata: Omit<SuggestionMetadata, "strategy">,
	): Promise<GeneratedSuggestion> {
		const context = this.deps.promptContextBuilder.build(turn, seed, steering, config);
		const promptChars = renderSuggestionPrompt(context).length;
		const result = await this.deps.modelClient.generateSuggestion(context, settings);
		return {
			text: result.text,
			usage: result.usage,
			noSuggestionReason: result.noSuggestionReason,
			diagnostics: result.diagnostics,
			metadata: {
				...metadata,
				strategy: "compact",
			},
			contextSummary: buildSuggestionContextSummary({
				turn,
				seed,
				steering,
				config,
				promptContext: context,
				promptChars,
				requestedStrategy: metadata.requestedStrategy,
				strategy: "compact",
			}),
		};
	}
}
