import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SuggestionContextSummary, SuggestionGenerationStatus, TurnContext } from "../../domain/suggestion.js";
import type { ExtensionUsageSummary } from "./ui-context.js";

export interface EditorHistoryState {
	entries: string[];
	index: number;
}

export class RuntimeRef {
	private currentContext: ExtensionContext | undefined;
	private generationEpoch = 0;
	private currentSuggestion: string | undefined;
	private suggestionRevision = 0;
	private lastTurnContext: TurnContext | undefined;
	private lastContextSummary: SuggestionContextSummary | undefined;
	private panelSuggestionStatus: string | undefined;
	private generationStatus: { status: SuggestionGenerationStatus; generationId?: number } | undefined;
	private panelUsageStatus: string | undefined;
	private extensionUsage: ExtensionUsageSummary | undefined;
	private panelLogStatus: { level: "debug" | "info" | "warn" | "error"; text: string } | undefined;
	private editorHistoryState: EditorHistoryState = { entries: [], index: -1 };

	public setContext(ctx: ExtensionContext): void {
		this.currentContext = ctx;
	}

	public clearContext(): void {
		this.currentContext = undefined;
	}

	public getContext(): ExtensionContext | undefined {
		return this.currentContext;
	}

	public bumpEpoch(): number {
		this.generationEpoch += 1;
		return this.generationEpoch;
	}

	public getEpoch(): number {
		return this.generationEpoch;
	}

	public setSuggestion(text: string | undefined): void {
		this.currentSuggestion = text?.trim() || undefined;
		this.suggestionRevision += 1;
	}

	public getSuggestion(): string | undefined {
		return this.currentSuggestion;
	}

	public getSuggestionRevision(): number {
		return this.suggestionRevision;
	}

	public setLastTurnContext(turn: TurnContext | undefined): void {
		this.lastTurnContext = turn;
	}

	public getLastTurnContext(): TurnContext | undefined {
		return this.lastTurnContext;
	}

	public setLastContextSummary(summary: SuggestionContextSummary | undefined): void {
		this.lastContextSummary = summary;
	}

	public getLastContextSummary(): SuggestionContextSummary | undefined {
		return this.lastContextSummary;
	}

	public setPanelSuggestionStatus(text: string | undefined): void {
		this.panelSuggestionStatus = text?.trim() || undefined;
	}

	public getPanelSuggestionStatus(): string | undefined {
		return this.panelSuggestionStatus;
	}

	public setGenerationStatus(status: SuggestionGenerationStatus | undefined, generationId?: number): void {
		if (generationId !== undefined && generationId !== this.generationEpoch) return;
		this.generationStatus = status === undefined ? undefined : { status, generationId };
	}

	public getGenerationStatus(): SuggestionGenerationStatus | undefined {
		return this.generationStatus?.status;
	}

	public setPanelUsageStatus(text: string | undefined): void {
		this.panelUsageStatus = text?.trim() || undefined;
	}

	public getPanelUsageStatus(): string | undefined {
		return this.panelUsageStatus;
	}

	public setExtensionUsage(usage: ExtensionUsageSummary | undefined): void {
		this.extensionUsage = usage;
	}

	public getExtensionUsage(): ExtensionUsageSummary | undefined {
		return this.extensionUsage;
	}

	public setPanelLogStatus(status: { level: "debug" | "info" | "warn" | "error"; text: string } | undefined): void {
		this.panelLogStatus = status;
	}

	public getPanelLogStatus(): { level: "debug" | "info" | "warn" | "error"; text: string } | undefined {
		return this.panelLogStatus;
	}

	public setEditorHistoryState(state: EditorHistoryState): void {
		const entries = state.entries.map((entry) => entry.trim()).filter(Boolean);
		const maxIndex = entries.length - 1;
		const index = entries.length === 0 ? -1 : Math.max(-1, Math.min(state.index, maxIndex));
		this.editorHistoryState = { entries, index };
	}

	public getEditorHistoryState(): EditorHistoryState {
		return {
			entries: [...this.editorHistoryState.entries],
			index: this.editorHistoryState.index,
		};
	}
}
