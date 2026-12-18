import type { PromptSuggesterConfig } from "../../config/types.js";
import type { SeedArtifact } from "../../domain/seed.js";
import type { SteeringSlice } from "../../domain/steering.js";
import type { Message } from "@earendil-works/pi-ai";
import type { SessionTranscriptProvider } from "../ports/session-transcript.js";

const IMAGE_PLACEHOLDER = "[image omitted from transcript-steering]";
const TRUNCATION_MARKER = "\n[transcript truncated]";

function textFromContent(content: Message["content"]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (block && typeof block === "object") {
				if (block.type === "text") return String(block.text ?? "");
				if (block.type === "thinking") return String(block.thinking ?? "");
				if (block.type === "toolCall") {
					return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
				}
				if (block.type === "image") return IMAGE_PLACEHOLDER;
			}
			return "";
		})
		.join("\n")
		.trim();
}

function estimateTranscriptChars(messages: Message[]): number {
	return messages.reduce((sum, message) => sum + textFromContent(message.content).length, 0);
}

function cloneMessages(messages: Message[]): Message[] {
	return JSON.parse(JSON.stringify(messages)) as Message[];
}

function normalizeMessage(message: Message): Message {
	if (message.role !== "user" && message.role !== "toolResult") return message;
	const content = message.content;
	if (typeof content === "string" || !content.some((block) => block.type === "image")) return message;
	return {
		...message,
		content: content.map((block) => block.type === "image"
			? { type: "text", text: IMAGE_PLACEHOLDER }
			: block),
	};
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars <= TRUNCATION_MARKER.length) return Array.from(text).slice(0, maxChars).join("");
	return `${Array.from(text).slice(0, maxChars - TRUNCATION_MARKER.length).join("")}${TRUNCATION_MARKER}`;
}

function truncateMessage(message: Message, maxChars: number): Message {
	const text = truncateText(textFromContent(message.content), maxChars);
	if (message.role === "system") return { ...message, content: text };
	if (message.role === "user" || message.role === "toolResult" || message.role === "assistant") {
		return { ...message, content: [{ type: "text", text }] };
	}
	return message;
}

function trimTranscriptMessages(messages: Message[], maxMessages: number, maxChars: number): Message[] {
	const normalized = cloneMessages(messages.map(normalizeMessage));
	const selected: Message[] = [];
	let remainingChars = Math.max(1, maxChars);
	for (let index = normalized.length - 1; index >= 0 && selected.length < Math.max(1, maxMessages); index -= 1) {
		const message = normalized[index];
		const messageChars = textFromContent(message.content).length;
		if (messageChars <= remainingChars) {
			selected.unshift(message);
			remainingChars -= messageChars;
			continue;
		}
		if (remainingChars > 0) selected.unshift(truncateMessage(message, remainingChars));
		break;
	}
	return selected;
}

export interface TranscriptSuggestionPromptContext {
	systemPrompt: string;
	transcriptMessages: Message[];
	transcriptMessageCount: number;
	transcriptCharCount: number;
	contextUsagePercent?: number;
	sessionId?: string;
	intentSeed: SeedArtifact | null;
	recentChanged: SteeringSlice["recentChanged"];
	customInstruction: string;
	noSuggestionToken: string;
	maxSuggestionChars: number;
}

export class TranscriptPromptContextBuilder {
	public constructor(
		private readonly config: PromptSuggesterConfig,
		private readonly transcriptProvider: SessionTranscriptProvider,
	) {}

	public build(
		seed: SeedArtifact | null,
		steering: SteeringSlice,
		overrideConfig?: PromptSuggesterConfig,
	): TranscriptSuggestionPromptContext {
		const config = overrideConfig ?? this.config;
		const transcript = this.transcriptProvider.getActiveTranscript();
		if (!transcript) {
			throw new Error("No active session transcript available for transcript-steering suggestion mode");
		}
		if (!transcript.systemPrompt.trim()) {
			throw new Error("Active session transcript is missing a system prompt");
		}
		const transcriptMessages = trimTranscriptMessages(
			transcript.messages,
			config.suggestion.transcriptMaxMessages,
			config.suggestion.transcriptMaxChars,
		);
		return {
			systemPrompt: transcript.systemPrompt,
			transcriptMessages,
			transcriptMessageCount: transcriptMessages.length,
			transcriptCharCount: estimateTranscriptChars(transcriptMessages),
			contextUsagePercent: transcript.contextUsagePercent,
			sessionId: transcript.sessionId,
			intentSeed: seed,
			recentChanged: steering.recentChanged.slice(0, config.steering.maxChangedExamples),
			customInstruction: config.suggestion.customInstruction,
			noSuggestionToken: config.suggestion.noSuggestionToken,
			maxSuggestionChars: config.suggestion.maxSuggestionChars,
		};
	}
}
