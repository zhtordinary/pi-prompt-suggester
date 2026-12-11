import type { StateStore } from "../ports/state-store.js";
import type { SuggestionSink } from "./turn-end.js";

export interface SessionStartOrchestratorDeps {
	stateStore: StateStore;
	suggestionSink: SuggestionSink;
}

export class SessionStartOrchestrator {
	public constructor(private readonly deps: SessionStartOrchestratorDeps) {}

	public async handle(): Promise<void> {
		const state = await this.deps.stateStore.load();
		await this.deps.suggestionSink.setUsage({
			suggester: state.suggestionUsage,
			seeder: state.seederUsage,
		});
		if (state.lastSuggestion) {
			await this.deps.suggestionSink.showSuggestion(state.lastSuggestion.text, { restore: true });
		}

	}
}
