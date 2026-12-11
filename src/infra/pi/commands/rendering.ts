import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LoggedEvent } from "../../../app/ports/event-log.js";
import type { AppComposition } from "../../../composition/root.js";
import type { PromptSuggesterConfig } from "../../../config/types.js";
import type { SuggestionContextSummary } from "../../../domain/suggestion.js";
import { formatTokens } from "../display.js";
import { asString, modelToRef, summarizeInstruction } from "./shared.js";

export function renderSeedTrace(events: LoggedEvent[], logPath: string = "Pi user data / prompt-suggester logs"): string {
	if (events.length === 0) {
		return "Suggester seed trace\n- no seeder events found in persistent logs.";
	}

	const withRunId = events.filter((event) => typeof event.meta?.runId === "string");
	const latestRunId = asString(withRunId.at(-1)?.meta?.runId);
	const scoped = latestRunId ? events.filter((event) => event.meta?.runId === latestRunId) : events;
	const lines = scoped.slice(-80).map((event) => {
		const time = event.at.split("T")[1]?.replace("Z", "") ?? event.at;
		const run = asString(event.meta?.runId);
		const step = event.meta?.step;
		const reason = asString(event.meta?.reason);
		const tool = asString(event.meta?.tool);
		const preview = asString(event.meta?.toolResultPreview) ?? asString(event.meta?.modelResponsePreview);
		const detailBits = [
			run ? `run=${run}` : undefined,
			step !== undefined ? `step=${step}` : undefined,
			tool ? `tool=${tool}` : undefined,
			reason ? `reason=${reason}` : undefined,
		].filter(Boolean);
		const detail = detailBits.length > 0 ? ` (${detailBits.join(", ")})` : "";
		const previewSuffix = preview ? ` | ${preview.slice(0, 180)}` : "";
		return `- ${time} ${event.message}${detail}${previewSuffix}`;
	});

	return [
		"Suggester seed trace",
		`- events shown: ${lines.length}`,
		latestRunId ? `- latest run: ${latestRunId}` : "- latest run: (unknown)",
		`- log file: ${logPath}`,
		...lines,
	].join("\n");
}

export function renderContextSummary(summary: SuggestionContextSummary | undefined): string {
	if (!summary) {
		return [
			"Suggester last context",
			"- (none yet in this running session; run a turn first)",
		].join("\n");
	}

	const modelText = summary.provider && summary.model
		? `${summary.provider}/${summary.model}`
		: summary.model ?? "(session-default)";
	const recentTurnsText = summary.layer2.recentTurnsPreview.length > 0
		? summary.layer2.recentTurnsPreview.map(
				(turn, index) => `  ${index + 1}. user=${JSON.stringify(turn.userPreview)} | assistant=${JSON.stringify(turn.assistantPreview)}`,
			)
		: ["  (none)"];
	const earlierPromptsText = summary.layer2.earlierUserPromptsPreview.length > 0
		? summary.layer2.earlierUserPromptsPreview.map((item, index) => `  ${index + 1}. ${JSON.stringify(item)}`)
		: ["  (none)"];
	const selectedKeyFilesText = summary.layer3.selectedKeyFiles.length > 0
		? summary.layer3.selectedKeyFiles.map(
				(file) => `  - ${file.path} [${file.category}] score=${file.score} (${file.matchReasons.join(", ")})`,
			)
		: ["  (none matched)"];
	const diag = summary.diagnostics;
	const diagnosticsLine = diag
		? `stop=${diag.stopReason ?? "(none)"} blocks=${diag.contentBlockTypes.join(",") || "(none)"} text=${diag.textBlockCount}/${diag.textChars}ch thinking=${diag.thinkingBlockCount}/${diag.thinkingChars}ch${summary.reasoningTokens !== undefined ? ` reasoningTokens=${summary.reasoningTokens}` : ""}${diag.errorMessage ? ` error=${JSON.stringify(diag.errorMessage)}` : ""}`
		: "(none)";

	return [
		"Suggester last context",
		`- captured: ${summary.capturedAt} (turn=${summary.turnId}, status=${summary.turnStatus})`,
		`- outcome: ${summary.outcome} (strategy=${summary.strategy}, requested=${summary.requestedStrategy}${summary.noSuggestionReason ? `, noSuggestionReason=${summary.noSuggestionReason}` : ""}${summary.fallbackReason ? `, fallback=${summary.fallbackReason}` : ""})`,
		`- model: ${modelText} (thinking=${summary.thinkingLevel ?? "session-default"}${summary.latencyMs !== undefined ? `, latency=${summary.latencyMs}ms` : ""}${summary.promptChars !== undefined ? `, prompt=${summary.promptChars} chars` : ""})`,
		...(summary.suggestionPreview ? [`- suggestion preview: ${JSON.stringify(summary.suggestionPreview)}`] : []),
		"Layer 1 (Current Turn):",
		`- currentUserPrompt (${summary.layer1.currentUserPromptChars} chars): ${summary.layer1.currentUserPromptPreview ? JSON.stringify(summary.layer1.currentUserPromptPreview) : "(empty)"}`,
		`- latestAssistantTurn (${summary.layer1.latestAssistantTurnChars} chars): ${summary.layer1.latestAssistantTurnPreview ? JSON.stringify(summary.layer1.latestAssistantTurnPreview) : "(empty)"}`,
		`- unresolvedQuestions (${summary.layer1.unresolvedQuestions.length}): ${summary.layer1.unresolvedQuestions.join(" | ") || "(none)"}`,
		`- touchedFiles (${summary.layer1.touchedFiles.length}): ${summary.layer1.touchedFiles.join(", ") || "(none)"}`,
		`- toolSignals (${summary.layer1.toolSignalsCount}): ${summary.layer1.toolSignals.join(", ") || "(none)"}`,
		`- abortContext: ${summary.layer1.hasAbortContext ? "yes" : "no"}`,
		"Layer 2 (Recent Conversation):",
		`- recentTurns: ${summary.layer2.recentTurnsCount}`,
		...recentTurnsText,
		`- earlierUserPrompts: ${summary.layer2.earlierUserPromptsCount}`,
		...earlierPromptsText,
		`- steering corrections=${summary.layer2.recentChangedCount}, customInstruction=${summary.layer2.hasCustomInstruction ? "yes" : "no"}`,
		"Layer 3 (Project Background):",
		`- seed: ${summary.layer3.hasSeed ? `present (${summary.layer3.seedGeneratedAt ?? "unknown"}, commit=${summary.layer3.seedSourceCommit ?? "unknown"})` : "missing"}`,
		`- compact background chars: ${summary.layer3.backgroundChars}`,
		`- selectedKeyFiles (${summary.layer3.selectedKeyFiles.length}/${summary.layer3.totalSeedKeyFiles}):`,
		...selectedKeyFilesText,
		`- omitted seed openQuestions: ${summary.layer3.omittedSeedOpenQuestionsCount}`,
		`- response diagnostics: ${diagnosticsLine}`,
	].join("\n");
}

export function renderStatus(
	seed: Awaited<ReturnType<AppComposition["stores"]["seedStore"]["load"]>>,
	state: Awaited<ReturnType<AppComposition["stores"]["stateStore"]["load"]>>,
	config: PromptSuggesterConfig,
	ctx?: ExtensionContext,
	activeVariantName?: string,
	logPath: string = "Pi user data / prompt-suggester logs",
	lastContextSummary?: SuggestionContextSummary,
): string {
	const steeringSummary = {
		exact: state.steeringHistory.filter((event) => event.classification === "accepted_exact").length,
		edited: state.steeringHistory.filter((event) => event.classification === "accepted_edited").length,
		changed: state.steeringHistory.filter((event) => event.classification === "changed_course").length,
	};
	const activeModel = modelToRef(ctx?.model);
	const combinedInput = state.suggestionUsage.inputTokens + state.seederUsage.inputTokens;
	const combinedOutput = state.suggestionUsage.outputTokens + state.seederUsage.outputTokens;
	const combinedCacheRead = state.suggestionUsage.cacheReadTokens + state.seederUsage.cacheReadTokens;
	const combinedCost = state.suggestionUsage.costTotal + state.seederUsage.costTotal;
	const suggesterPromptTokens = state.suggestionUsage.last?.inputTokens ?? 0;
	const compactUsageLine = `suggester usage: ↑${formatTokens(combinedInput)} ↓${formatTokens(combinedOutput)} R${formatTokens(combinedCacheRead)} $${combinedCost.toFixed(3)} (${state.suggestionUsage.calls} sugg, ${state.seederUsage.calls} seed), last suggester prompt: ${formatTokens(suggesterPromptTokens)} tok`;
	const lastContextLine = lastContextSummary
		? `outcome=${lastContextSummary.outcome}, recentTurns=${lastContextSummary.layer2.recentTurnsCount}, earlierPrompts=${lastContextSummary.layer2.earlierUserPromptsCount}, keyFiles=${lastContextSummary.layer3.selectedKeyFiles.length}/${lastContextSummary.layer3.totalSeedKeyFiles}${lastContextSummary.noSuggestionReason ? `, noneReason=${lastContextSummary.noSuggestionReason}` : ""} (use /suggester context)`
		: "(none yet in this running session; use /suggester context after a turn)";

	return [
		"Suggester status",
		`- seed: ${seed ? `present (${seed.generatedAt})` : "missing"}`,
		`- key files: ${seed?.keyFiles.map((file) => `${file.path} [${file.category}]`).join(", ") || "(none)"}`,
		`- last reseed reason: ${seed?.lastReseedReason ?? "(none)"}`,
		`- implementation status: ${seed?.implementationStatusSummary?.slice(0, 140) ?? "(none)"}`,
		`- active session model: ${activeModel}`,
		`- config schemaVersion: ${config.schemaVersion}`,
		`- active variant: ${activeVariantName ?? "default"}`,
		`- custom instruction: ${summarizeInstruction(config.suggestion.customInstruction)}`,
		`- display mode: ${config.suggestion.displayMode}`,
		`- suggestion strategy: ${config.suggestion.strategy}`,
		`- steering transcript guardrails: ctx<=${config.suggestion.transcriptMaxContextPercent}% msgs<=${config.suggestion.transcriptMaxMessages} chars<=${config.suggestion.transcriptMaxChars} rollout=${config.suggestion.transcriptRolloutPercent}%`,
		"- local experiment controls: /suggesterSettings → strategy / variants / transcript guardrails",
		`- models (config): seeder=${config.inference.seederModel}, suggester=${config.inference.suggesterModel}`,
		`- thinking (config): seeder=${config.inference.seederThinking}, suggester=${config.inference.suggesterThinking}`,
		`- ${compactUsageLine}`,
		`- logs: ${logPath} (use /suggester seed-trace)`,
		`- last context: ${lastContextLine}`,
		`- last suggestion: ${state.lastSuggestion?.text ?? "(none)"}`,
		`- steering history: exact=${steeringSummary.exact}, edited=${steeringSummary.edited}, changed=${steeringSummary.changed}`,
	].join("\n");
}
