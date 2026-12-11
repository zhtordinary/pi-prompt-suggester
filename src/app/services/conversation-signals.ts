import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SuggestionUsage, TurnContext, TurnStatus } from "../../domain/suggestion.js";

export function textFromContent(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "text") return "";
			const text = (block as { text?: unknown }).text;
			return typeof text === "string" ? text.trim() : String(text ?? "").trim();
		})
		.filter(Boolean)
		.join("\n\n")
		.trim();
}

function messageText(message: AgentMessage): string {
	return textFromContent((message as { content?: unknown }).content);
}

function isAssistantMessage(message: AgentMessage): boolean {
	return (message as { role?: unknown }).role === "assistant";
}

function isUserMessage(message: AgentMessage): boolean {
	return (message as { role?: unknown }).role === "user";
}

function latestUserText(messages: AgentMessage[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (!isUserMessage(messages[index])) continue;
		const text = messageText(messages[index]);
		if (text) return text;
	}
	return undefined;
}

function collectAssistantText(messages: AgentMessage[]): string {
	return messages
		.filter(isAssistantMessage)
		.map(messageText)
		.filter(Boolean)
		.join("\n\n")
		.trim();
}

function extractLatestAssistantUsage(messages: AgentMessage[]): SuggestionUsage | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		if (isAssistantMessage(messages[index])) {
			return extractUsage(messages[index]);
		}
	}
	return undefined;
}

function extractToolSignals(messages: AgentMessage[]): { toolSignals: string[]; touchedFiles: string[] } {
	const toolSignals: string[] = [];
	const touchedFiles = new Set<string>();

	for (const message of messages) {
		if (isAssistantMessage(message) && Array.isArray((message as { content?: unknown }).content)) {
			for (const block of (message as { content: unknown[] }).content) {
				if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "toolCall") continue;
				const toolCall = block as {
					name?: unknown;
					arguments?: unknown;
				};
				const args = toolCall.arguments && typeof toolCall.arguments === "object"
					? toolCall.arguments as Record<string, unknown>
					: {};
				const pathValue = typeof args.path === "string" ? args.path : undefined;
				const fileValue = typeof args.file === "string" ? args.file : undefined;
				const patternValue = typeof args.pattern === "string" ? args.pattern : undefined;
				const commandValue = typeof args.command === "string" ? args.command : undefined;
				const target = pathValue ?? fileValue ?? patternValue ?? commandValue;
				const name = typeof toolCall.name === "string" ? toolCall.name : "tool";
				toolSignals.push(`${name}${target ? `(${target})` : ""}`);
				if (pathValue) touchedFiles.add(pathValue.replace(/^@/, ""));
				if (fileValue) touchedFiles.add(fileValue.replace(/^@/, ""));
			}
		}
		if ((message as { role?: unknown }).role === "toolResult" && (message as { isError?: unknown }).isError) {
			const toolName = (message as { toolName?: unknown }).toolName;
			toolSignals.push(`${typeof toolName === "string" ? toolName : "tool"}:error`);
		}
	}

	return { toolSignals, touchedFiles: Array.from(touchedFiles) };
}

const QUESTION_END = /[?？](?:["'”’」』】）)\]》*_`~]*)$/u;

export function extractUnresolvedQuestions(text: string, maxQuestions?: number): string[] {
	const limit = maxQuestions === undefined ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(maxQuestions));
	if (limit === 0) return [];
	const questions: string[] = [];
	for (const rawLine of text.split(/\r?\n+/)) {
		const line = rawLine.trim();
		const match = line.match(QUESTION_END);
		if (!match || match.index === undefined) continue;
		const beforeQuestion = line.slice(0, match.index).replace(/[\s\p{P}\p{S}`*_~]+/gu, "");
		if (!beforeQuestion || !/[\p{L}\p{N}]/u.test(beforeQuestion)) continue;
		questions.push(line);
		if (questions.length >= limit) break;
	}
	return questions;
}

function extractUsage(message: AgentMessage): SuggestionUsage | undefined {
	const usage = (message as AgentMessage & { usage?: unknown }).usage as Partial<{
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		reasoning: number;
		totalTokens: number;
		cost: { total?: number };
	}> | undefined;
	if (!usage) return undefined;
	return {
		inputTokens: Number(usage.input ?? 0),
		outputTokens: Number(usage.output ?? 0),
		cacheReadTokens: Number(usage.cacheRead ?? 0),
		cacheWriteTokens: Number(usage.cacheWrite ?? 0),
		totalTokens: Number(usage.totalTokens ?? 0),
		costTotal: Number(usage.cost?.total ?? 0),
		...(typeof usage.reasoning === "number" ? { reasoningTokens: usage.reasoning } : {}),
	};
}

interface ExtractedTurn {
	userText: string;
	assistantText: string;
	touchedFiles: string[];
}

function extractConversationTurns(messages: AgentMessage[]): ExtractedTurn[] {
	const turns: Array<{ userText: string; assistantParts: string[]; messages: AgentMessage[] }> = [];
	let current: { userText: string; assistantParts: string[]; messages: AgentMessage[] } | undefined;

	for (const message of messages) {
		if (isUserMessage(message)) {
			const userText = messageText(message);
			if (!userText) continue;
			if (current) turns.push(current);
			current = { userText, assistantParts: [], messages: [message] };
			continue;
		}
		if (current) {
			current.messages.push(message);
			if (isAssistantMessage(message)) {
				const assistantText = messageText(message);
				if (assistantText) current.assistantParts.push(assistantText);
			}
		}
	}
	if (current) turns.push(current);
	return turns.map((turn) => ({
		userText: turn.userText,
		assistantText: turn.assistantParts.join("\n\n").trim(),
		touchedFiles: extractToolSignals(turn.messages).touchedFiles,
	}));
}

function normalizePromptKey(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function extractHistoryBeforeCurrent(
	branchMessages: AgentMessage[],
	currentUserPrompt?: string,
): {
	recentTurns: Array<{ userText: string; assistantText: string }>;
	earlierUserPrompts: string[];
	recentUserPrompts: string[];
	recentTouchedFiles: string[];
} {
	const turns = extractConversationTurns(branchMessages);
	let beforeCurrent = turns;
	if (currentUserPrompt) {
		let currentIndex = -1;
		for (let index = turns.length - 1; index >= 0; index -= 1) {
			if (turns[index].userText === currentUserPrompt) {
				currentIndex = index;
				break;
			}
		}
		beforeCurrent = currentIndex >= 0
			? turns.slice(0, currentIndex)
			: turns.filter((turn) => turn.userText !== currentUserPrompt);
	}

	const recentSlice = beforeCurrent.slice(-3);
	const recentTurns = [...recentSlice].reverse().map((turn) => ({
		userText: turn.userText,
		assistantText: turn.assistantText,
	}));

	const currentKey = currentUserPrompt ? normalizePromptKey(currentUserPrompt) : "";
	const recentUserKeys = new Set(recentTurns.map((turn) => normalizePromptKey(turn.userText)));
	const olderTurns = beforeCurrent.slice(0, Math.max(0, beforeCurrent.length - 3));
	const olderCandidates = olderTurns.length > 0
		? [olderTurns[0], ...olderTurns.slice(-3)]
		: [];
	const earlierUserPrompts: string[] = [];
	const seenEarlier = new Set<string>();
	for (const candidate of olderCandidates) {
		const key = normalizePromptKey(candidate.userText);
		if (!key || key === currentKey || recentUserKeys.has(key) || seenEarlier.has(key)) continue;
		seenEarlier.add(key);
		earlierUserPrompts.push(candidate.userText);
	}

	const recentUserPrompts: string[] = [];
	const seenRecent = new Set<string>();
	for (const prompt of [...recentTurns.map((turn) => turn.userText), ...earlierUserPrompts]) {
		const key = normalizePromptKey(prompt);
		if (!key || seenRecent.has(key)) continue;
		seenRecent.add(key);
		recentUserPrompts.push(prompt);
	}

	const recentTouchedFiles = Array.from(
		new Set(recentSlice.flatMap((turn) => turn.touchedFiles)),
	);

	return {
		recentTurns,
		earlierUserPrompts,
		recentUserPrompts,
		recentTouchedFiles,
	};
}

function currentBranchSlice(branchMessages: AgentMessage[], currentUserPrompt?: string): AgentMessage[] {
	if (!currentUserPrompt) return [];
	for (let index = branchMessages.length - 1; index >= 0; index -= 1) {
		if (isUserMessage(branchMessages[index]) && messageText(branchMessages[index]) === currentUserPrompt) {
			return branchMessages.slice(index);
		}
	}
	return [];
}

function contextForTurn(params: {
	turnId: string;
	sourceLeafId: string;
	assistantText: string;
	assistantUsage?: SuggestionUsage;
	status: TurnStatus;
	occurredAt: string;
	messagesFromPrompt: AgentMessage[];
	branchMessages: AgentMessage[];
	currentUserPrompt?: string;
	abortContextNote?: string;
}): TurnContext {
	const currentUserPrompt = params.currentUserPrompt;
	const history = extractHistoryBeforeCurrent(params.branchMessages, currentUserPrompt);
	const { toolSignals, touchedFiles } = extractToolSignals(params.messagesFromPrompt);
	return {
		turnId: params.turnId,
		sourceLeafId: params.sourceLeafId,
		assistantText: params.assistantText,
		assistantUsage: params.assistantUsage,
		status: params.status,
		occurredAt: params.occurredAt,
		recentUserPrompts: history.recentUserPrompts,
		recentTurns: history.recentTurns,
		earlierUserPrompts: history.earlierUserPrompts,
		currentUserPrompt,
		toolSignals,
		touchedFiles,
		recentTouchedFiles: history.recentTouchedFiles,
		unresolvedQuestions: extractUnresolvedQuestions(params.assistantText),
		abortContextNote: params.abortContextNote,
	};
}

function buildPlaceholderTurnContext(params: {
	turnId: string;
	sourceLeafId: string;
	messagesFromPrompt: AgentMessage[];
	branchMessages: AgentMessage[];
	occurredAt: string;
}): TurnContext | null {
	const lastMessage = params.messagesFromPrompt.at(-1);
	if (!lastMessage) return null;
	const currentUserPrompt = latestUserText(params.messagesFromPrompt) ?? latestUserText(params.branchMessages);
	if ((lastMessage as { role?: unknown }).role === "toolResult") {
		const status: TurnStatus = (lastMessage as { isError?: unknown }).isError ? "error" : "success";
		return contextForTurn({
			...params,
			assistantText: status === "error" ? "[error/toolcall]" : "[toolcall]",
			status,
			currentUserPrompt,
		});
	}
	if (isAssistantMessage(lastMessage)) return null;
	return contextForTurn({
		...params,
		assistantText: "[empty]",
		status: "success",
		currentUserPrompt,
	});
}

export function buildTurnContext(params: {
	turnId: string;
	sourceLeafId: string;
	messagesFromPrompt: AgentMessage[];
	branchMessages: AgentMessage[];
	occurredAt: string;
}): TurnContext | null {
	const latestMessage = params.messagesFromPrompt.at(-1);
	if (!latestMessage) return null;
	if (!isAssistantMessage(latestMessage)) return buildPlaceholderTurnContext(params);

	const assistantText = collectAssistantText(params.messagesFromPrompt);
	const status: TurnStatus = (latestMessage as { stopReason?: unknown }).stopReason === "error"
		? "error"
		: (latestMessage as { stopReason?: unknown }).stopReason === "aborted"
			? "aborted"
			: "success";
	const currentUserPrompt = latestUserText(params.messagesFromPrompt) ?? latestUserText(params.branchMessages);
	return contextForTurn({
		...params,
		assistantText,
		assistantUsage: extractLatestAssistantUsage(params.messagesFromPrompt),
		status,
		currentUserPrompt,
		abortContextNote:
			status === "aborted"
				? "The previous agent turn ended with stopReason=aborted. The user likely interrupted execution and wants a better next instruction."
				: undefined,
	});
}

export function buildAbortedTurnContext(params: {
	turnId: string;
	sourceLeafId?: string;
	branchMessages: AgentMessage[];
	occurredAt?: string;
}): TurnContext {
	const currentUserPrompt = latestUserText(params.branchMessages);
	const currentMessages = currentBranchSlice(params.branchMessages, currentUserPrompt);
	const assistantText = collectAssistantText(currentMessages) || "[aborted]";
	const history = extractHistoryBeforeCurrent(params.branchMessages, currentUserPrompt);
	const { toolSignals, touchedFiles } = extractToolSignals(currentMessages);
	return {
		turnId: params.turnId,
		sourceLeafId: params.sourceLeafId ?? params.turnId,
		assistantText,
		assistantUsage: extractLatestAssistantUsage(currentMessages),
		status: "aborted",
		occurredAt: params.occurredAt ?? new Date().toISOString(),
		recentUserPrompts: history.recentUserPrompts,
		recentTurns: history.recentTurns,
		earlierUserPrompts: history.earlierUserPrompts,
		currentUserPrompt,
		toolSignals,
		touchedFiles,
		recentTouchedFiles: history.recentTouchedFiles,
		unresolvedQuestions: extractUnresolvedQuestions(assistantText),
		abortContextNote: "The user explicitly aborted the previous agent turn. Suggest a clear next prompt that either resumes intentionally or redirects the work.",
	};
}

export function extractUserText(message: AgentMessage): string {
	return messageText(message);
}
