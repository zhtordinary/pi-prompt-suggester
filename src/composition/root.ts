import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PromptSuggesterConfig } from "../config/types.js";
import { FileConfigLoader } from "../config/loader.js";
import { ConsoleLogger } from "../infra/logging/console-logger.js";
import { NdjsonEventLog } from "../infra/logging/ndjson-event-log.js";
import { InMemoryTaskQueue } from "../infra/queue/in-memory-task-queue.js";
import { GitClient } from "../infra/vcs/git-client.js";
import { Sha256FileHash } from "../infra/hashing/sha256-file-hash.js";
import { JsonSeedStore } from "../infra/storage/json-seed-store.js";
import { PiModelClient } from "../infra/model/pi-model-client.js";
import { SystemClock } from "../infra/clock/system-clock.js";
import { StalenessChecker } from "../app/services/staleness-checker.js";
import { PromptContextBuilder } from "../app/services/prompt-context-builder.js";
import { TranscriptPromptContextBuilder } from "../app/services/transcript-prompt-context-builder.js";
import { SuggestionEngine } from "../app/services/suggestion-engine.js";
import { SteeringClassifier } from "../app/services/steering-classifier.js";
import { ReseedRunner } from "../app/orchestrators/reseed-runner.js";
import { SessionStartOrchestrator } from "../app/orchestrators/session-start.js";
import { TurnEndOrchestrator } from "../app/orchestrators/turn-end.js";
import { UserSubmitOrchestrator } from "../app/orchestrators/user-submit.js";
import { PiSuggestionSink, refreshSuggesterUi } from "../infra/pi/ui-adapter.js";
import { SessionStateStore } from "../infra/pi/session-state-store.js";
import { ExtensionAccountingLedger } from "../infra/pi/accounting-ledger.js";
import { RuntimeRef } from "../infra/pi/runtime-ref.js";
import { createUiContext } from "../infra/pi/ui-context.js";
import { SuggesterVariantStore } from "../infra/pi/suggester-variant-store.js";
import { PiSessionTranscriptProvider } from "../infra/pi/session-transcript-provider.js";
import { getSuggesterStoragePaths, migrateLegacyProjectStorage } from "../infra/storage/suggester-paths.js";

export interface AppComposition {
	config: PromptSuggesterConfig;
	runtimeRef: RuntimeRef;
	accounting: ExtensionAccountingLedger;
	modelHost: Pick<ExtensionAPI, "events" | "getThinkingLevel">;
	stores: {
		seedStore: JsonSeedStore;
		stateStore: SessionStateStore;
		variantStore: SuggesterVariantStore;
	};
	eventLog: NdjsonEventLog;
	paths: ReturnType<typeof getSuggesterStoragePaths>;
	orchestrators: {
		sessionStart: SessionStartOrchestrator;
		agentEnd: TurnEndOrchestrator;
		userSubmit: UserSubmitOrchestrator;
		reseedRunner: ReseedRunner;
	};
}

export async function createAppComposition(
	pi: ExtensionAPI,
	cwd: string = process.cwd(),
	onArchiveIdle?: () => void,
): Promise<AppComposition> {
	await migrateLegacyProjectStorage(cwd);
	const paths = getSuggesterStoragePaths(cwd);
	const config = await new FileConfigLoader(cwd).load();
	const runtimeRef = new RuntimeRef();
	const variantStore = new SuggesterVariantStore(cwd, paths.projectDir);
	await variantStore.init();
	const uiContext = createUiContext({
		runtimeRef,
		config,
		variantStore,
		getSessionThinkingLevel: () => pi.getThinkingLevel(),
	});
	const eventLog = new NdjsonEventLog(paths.eventLogPath);
	const logger = new ConsoleLogger(config.logging.level, {
		getContext: () => runtimeRef.getContext(),
		statusKey: "suggester-events",
		mirrorToConsoleWhenNoUi: false,
		eventLog,
		setWidgetLogStatus: (status) => {
			runtimeRef.setPanelLogStatus(status);
			refreshSuggesterUi(uiContext);
		},
	});
	const taskQueue = new InMemoryTaskQueue();
	const vcs = new GitClient(cwd);
	const fileHash = new Sha256FileHash();
	const seedStore = new JsonSeedStore(paths.seedPath);
	const suggestionSink = new PiSuggestionSink(uiContext);
	let stateStore: SessionStateStore;
	const accounting = new ExtensionAccountingLedger(pi, runtimeRef, { load: () => stateStore.load() }, undefined, onArchiveIdle);
	stateStore = new SessionStateStore(cwd, () => runtimeRef.getContext()?.sessionManager, paths.projectDir, async (context, kind, usage) => {
		await accounting.recordCoverage(context, kind, usage);
		if (kind !== "seeder" || !usage.accounting) return;
		const matches = () => {
			const manager = runtimeRef.getContext()?.sessionManager;
			return !!manager && !!usage.accounting && manager.getSessionId() === usage.accounting.sessionId && manager.getSessionFile() === usage.accounting.sessionFile;
		};
		if (!matches()) return;
		const state = await stateStore.load();
		if (matches()) await suggestionSink.setUsage({ suggester: state.suggestionUsage, seeder: state.seederUsage });
	}, onArchiveIdle);
	const modelClient = new PiModelClient(runtimeRef, logger, cwd, accounting, pi);
	const clock = new SystemClock();

	const stalenessChecker = new StalenessChecker({
		config,
		fileHash,
		vcs,
		cwd,
	});

	const promptContextBuilder = new PromptContextBuilder(config);
	const transcriptPromptContextBuilder = new TranscriptPromptContextBuilder(
		config,
		new PiSessionTranscriptProvider(runtimeRef),
	);
	const suggestionEngine = new SuggestionEngine({
		config,
		modelClient,
		promptContextBuilder,
		transcriptPromptContextBuilder,
	});
	const steeringClassifier = new SteeringClassifier(config);

	const reseedRunner = new ReseedRunner({
		config,
		seedStore,
		stateStore,
		modelClient,
		taskQueue,
		logger,
		fileHash,
		vcs,
		cwd,
		onArchiveIdle,
	});

	const sessionStart = new SessionStartOrchestrator({ stateStore, suggestionSink });

	const agentEnd = new TurnEndOrchestrator({
		config,
		seedStore,
		stateStore,
		stalenessChecker,
		reseedRunner,
		suggestionEngine,
		suggestionSink,
		logger,
		checkForStaleness: config.reseed.checkAfterEveryTurn,
		variantStore,
		onContextSummary: (summary, generationId) => {
			if (generationId === undefined || generationId === runtimeRef.getEpoch()) {
				runtimeRef.setLastContextSummary(summary);
			}
		},
		isGenerationCurrent: (generationId) => generationId === undefined || generationId === runtimeRef.getEpoch(),
	});

	const userSubmit = new UserSubmitOrchestrator({
		stateStore,
		steeringClassifier,
		clock,
		logger,
		suggestionSink,
		historyWindow: config.steering.historyWindow,
	});

	return {
		config,
		runtimeRef,
		accounting,
		modelHost: pi,
		stores: {
			seedStore,
			stateStore,
			variantStore,
		},
		eventLog,
		paths,
		orchestrators: {
			sessionStart,
			agentEnd,
			userSubmit,
			reseedRunner,
		},
	};
}
