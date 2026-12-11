import { getAgentDir, type ExtensionAPI, type ExtensionContext, type InputEvent } from "@earendil-works/pi-coding-agent";
import { createAppComposition, type AppComposition } from "./composition/root.js";
import { FileConfigLoader } from "./config/loader.js";
import { PiExtensionAdapter, type ExtensionWiring } from "./infra/pi/extension-adapter.js";
import { ArchiveGuard } from "./infra/pi/archive-guard.js";
import { GhostSuggestionEditor } from "./infra/pi/ghost-suggestion-editor.js";
import { getGhostEditorSyncAction, type GhostEditorInstallState } from "./infra/pi/ghost-editor-installation.js";
import { acquireSessionLifecycleLease } from "./infra/pi/session-lifecycle-lease.js";
import {
	handleConfigCommand,
	handleInstructionCommand,
	handleModelCommand,
	handleSeedTraceCommand,
	handleSettingsUiCommand,
	handleThinkingCommand,
	handleVariantCommand,
	handleAbCommand,
	renderContextSummary,
	renderStatus,
} from "./infra/pi/command-handlers.js";
import { acceptWidgetSuggestion, refreshSuggesterUi } from "./infra/pi/ui-adapter.js";
import { createUiContext, type UiContextLike } from "./infra/pi/ui-context.js";

export const ARCHIVE_GUARD_PROTOCOL = "pi-prompt-suggester:archive-guard:v1";

export default function suggester(pi: ExtensionAPI) {
	let compositionPromise: Promise<AppComposition> | undefined;
	let composition: AppComposition | undefined;
	let currentSessionId: string | undefined;
	let ghostEditorInstallState: GhostEditorInstallState | undefined;
	let sessionLease: { agentDir: string; sessionId: string; release: () => void } | undefined;
	const archiveGuard = new ArchiveGuard(() => currentSessionId, () => {
		if (!composition) return compositionPromise
			? { status: "busy", kind: "suggester", workId: "initializing" }
			: { status: "blocked", reason: "suggester_runtime_unavailable" };
		const accounting = composition.accounting.archiveWork();
		if (accounting.status !== "ready") return accounting;
		if (composition.orchestrators.reseedRunner.isRunning()) return { status: "busy", kind: "seeder", workId: "reseed-running" };
		if (composition.stores.stateStore.isArchiveBusy()) return { status: "busy", kind: "suggester", workId: "state-writing" };
		return { status: "ready" };
	}, (held) => composition?.accounting.setArchiveHeld(held), (operation) => {
		pi.events?.emit?.("pi-web:archive-barrier-update:v1", {
			version: 1,
			participant: "pi-prompt-suggester",
			operationId: operation.id,
			sessionId: operation.sessionId,
		});
	});
	const removeArchiveListener = pi.events?.on?.("pi-web:archive-barrier:v1", (event: unknown) => archiveGuard.handle(event));

	function releaseSessionLease(): void {
		const current = sessionLease;
		sessionLease = undefined;
		current?.release();
	}

	function syncGhostEditorInstallation(ctx: ExtensionContext, composition: AppComposition): void {
		if (!ctx.hasUI) return;
		const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
		switch (getGhostEditorSyncAction({
			state: ghostEditorInstallState,
			context: ctx,
			displayMode: composition.config.suggestion.displayMode,
			sessionFile,
		})) {
			case "noop":
				return;
			case "uninstall":
				ctx.ui.setEditorComponent(undefined);
				ghostEditorInstallState = undefined;
				return;
			case "install":
				break;
		}

		ctx.ui.setEditorComponent((
			tui: ConstructorParameters<typeof GhostSuggestionEditor>[0],
			theme: ConstructorParameters<typeof GhostSuggestionEditor>[1],
			kb: ConstructorParameters<typeof GhostSuggestionEditor>[2],
		) =>
			new GhostSuggestionEditor(
				tui,
				theme,
				kb,
				() => composition.runtimeRef.getSuggestion(),
				() => composition.runtimeRef.getSuggestionRevision(),
				composition.config.suggestion.ghostAcceptKeys,
				() => composition.runtimeRef.getEditorHistoryState(),
				(state) => composition.runtimeRef.setEditorHistoryState(state),
			),
		);
		ghostEditorInstallState = { context: ctx, sessionFile };
	}

	async function getComposition(cwd: string = process.cwd()): Promise<AppComposition> {
		if (!compositionPromise) {
			const created = createAppComposition(pi, cwd, () => archiveGuard.notify()).then((resolved) => {
				composition = resolved;
				resolved.accounting.setArchiveHeld(archiveGuard.held);
				archiveGuard.notify();
				return resolved;
			}, (error) => {
				if (compositionPromise === created) compositionPromise = undefined;
				archiveGuard.notify();
				throw error;
			});
			compositionPromise = created;
		}
		return compositionPromise;
	}

	async function setRuntimeContext(ctx: ExtensionContext): Promise<AppComposition> {
		if (ctx.sessionManager.getSessionFile()) {
			const sessionId = ctx.sessionManager.getSessionId();
			if (!sessionLease || sessionLease.sessionId !== sessionId) {
				throw new Error("Session lifecycle lease is unavailable");
			}
		}
		const composition = await getComposition(ctx.cwd);
		composition.runtimeRef.setContext(ctx);
		return composition;
	}

	async function refreshModelConfig(ctx: ExtensionContext, composition: AppComposition): Promise<boolean> {
		const next = await new FileConfigLoader(ctx.cwd).load({ readOnly: true });
		if (composition.runtimeRef.getContext() !== ctx) return false;
		Object.assign(composition.config.inference, next.inference);
		return true;
	}

	function getUiContext(composition: AppComposition): UiContextLike {
		return createUiContext({
			runtimeRef: composition.runtimeRef,
			config: composition.config,
			variantStore: composition.stores.variantStore,
			getSessionThinkingLevel: () => pi.getThinkingLevel(),
		});
	}

	function syncSuggestionUi(ctx: ExtensionContext, composition: AppComposition): void {
		if (!ctx.hasUI) return;
		syncGhostEditorInstallation(ctx, composition);
		refreshSuggesterUi(getUiContext(composition));
	}

	pi.registerShortcut("f2", {
		description: "Accept prompt suggestion",
		handler: async (ctx: ExtensionContext) => archiveGuard.run(async () => {
			const composition = await setRuntimeContext(ctx);
			const result = acceptWidgetSuggestion(getUiContext(composition));
			if (result === "mismatch") {
				ctx.ui.notify("Current editor text no longer matches the suggestion.", "warning");
			}
		}),
	});

	const wiring: ExtensionWiring = {
		onSessionStart: async (ctx) => {
			const sessionFile = ctx.sessionManager.getSessionFile();
			const sessionId = ctx.sessionManager.getSessionId();
			currentSessionId = sessionId;
			const agentDir = getAgentDir();
			if (!sessionFile) {
				releaseSessionLease();
			} else if (!sessionLease || sessionLease.agentDir !== agentDir || sessionLease.sessionId !== sessionId) {
				releaseSessionLease();
				const release = acquireSessionLifecycleLease(agentDir, sessionId, "shared");
				sessionLease = { agentDir, sessionId, release };
			}
			const composition = await setRuntimeContext(ctx);
			composition.runtimeRef.bumpEpoch();
			composition.runtimeRef.setGenerationStatus(undefined);
			syncSuggestionUi(ctx, composition);
			await composition.orchestrators.sessionStart.handle();
		},
		onSessionShutdown: async (ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			try {
				if (!compositionPromise) return;
				const composition = await compositionPromise;
				if (composition.runtimeRef.getContext()?.sessionManager === ctx.sessionManager) {
					composition.runtimeRef.bumpEpoch();
					composition.runtimeRef.setGenerationStatus(undefined);
					composition.runtimeRef.clearContext();
				}
				composition.accounting.abortInFlightForShutdown();
				const drainResults = await Promise.allSettled([
					composition.orchestrators.reseedRunner.shutdown(),
					composition.stores.stateStore.shutdown(),
				]);
				const accountingResults = await Promise.allSettled([composition.accounting.shutdown()]);
				const failures = [...drainResults, ...accountingResults].filter(
					(result): result is PromiseRejectedResult => result.status === "rejected",
				);
				if (failures.length > 0) {
					throw new AggregateError(failures.map((result) => result.reason), "Session shutdown did not complete");
				}
			} finally {
				if (sessionLease?.sessionId === sessionId) {
					releaseSessionLease();
				}
				currentSessionId = undefined;
				removeArchiveListener?.();
			}
		},
		onAgentEnd: async (turn, ctx) => {
			if (!turn) return;
			const composition = await setRuntimeContext(ctx);
			const generationId = composition.runtimeRef.bumpEpoch();
			composition.runtimeRef.setGenerationStatus(undefined);
			syncSuggestionUi(ctx, composition);
			if (!await refreshModelConfig(ctx, composition)) return;
			composition.runtimeRef.setLastTurnContext(turn);
			try {
				await composition.orchestrators.agentEnd.handle(turn, generationId);
			} catch (error) {
				if (!ctx.signal?.aborted && !composition.accounting.isClosing) {
					composition.runtimeRef.setGenerationStatus("failed", generationId);
					syncSuggestionUi(ctx, composition);
					throw error;
				}
			}
		},
		onAgentSettled: (event, ctx) => {
			const activeComposition = composition;
			if (!activeComposition || !event.aborted || activeComposition.runtimeRef.getContext()?.sessionManager !== ctx.sessionManager) return;
			activeComposition.runtimeRef.bumpEpoch();
			activeComposition.runtimeRef.setGenerationStatus(undefined);
			if (ctx.hasUI) refreshSuggesterUi(getUiContext(activeComposition));
			activeComposition.accounting.abortInFlightForAbort();
		},
		onUserSubmit: async (event: InputEvent, ctx) => {
			const composition = await setRuntimeContext(ctx);
			composition.runtimeRef.bumpEpoch();
			composition.runtimeRef.setGenerationStatus(undefined);
			syncSuggestionUi(ctx, composition);
			await composition.orchestrators.userSubmit.handle({
				turnId: ctx.sessionManager.getLeafId() ?? `input-${Date.now()}`,
				userPrompt: event.text,
				source: event.source,
			});
		},
		onReseedCommand: async (ctx) => {
			const composition = await setRuntimeContext(ctx);
			if (!await refreshModelConfig(ctx, composition)) return;
			await composition.orchestrators.reseedRunner.trigger({
				reason: "manual",
				changedFiles: [],
			});
			ctx.ui.notify("suggester reseed queued", "info");
		},
		onStatusCommand: async (ctx) => {
			const composition = await setRuntimeContext(ctx);
			const [seed, state] = await Promise.all([
				composition.stores.seedStore.load(),
				composition.stores.stateStore.load(),
			]);
			const effectiveConfig = composition.stores.variantStore.getEffectiveConfig(composition.config);
			pi.sendMessage(
				{
					customType: "prompt-suggester-status",
					content: renderStatus(
						seed,
						state,
						effectiveConfig,
						ctx,
						composition.stores.variantStore.getActiveVariantName(),
						composition.paths.eventLogPath,
						composition.runtimeRef.getLastContextSummary(),
					),
					display: true,
				},
				{ triggerTurn: false },
			);
		},
		onContextCommand: async (ctx) => {
			const composition = await setRuntimeContext(ctx);
			pi.sendMessage(
				{
					customType: "prompt-suggester-context",
					content: renderContextSummary(composition.runtimeRef.getLastContextSummary()),
					display: true,
				},
				{ triggerTurn: false },
			);
		},
		onModelCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleModelCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onThinkingCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleThinkingCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onConfigCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleConfigCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onInstructionCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleInstructionCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onVariantCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleVariantCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onAbCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleAbCommand(args, ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onSettingsUiCommand: async (ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleSettingsUiCommand(ctx, composition);
			syncSuggestionUi(ctx, composition);
		},
		onSeedTraceCommand: async (args, ctx) => {
			const composition = await setRuntimeContext(ctx);
			await handleSeedTraceCommand(args, pi, composition);
			ctx.ui.notify("suggester seed trace sent to chat", "info");
		},
	};
	// SAFETY: wrapping preserves every wiring key, its arguments, and its Promise<void> result.
	const guarded = Object.fromEntries(Object.entries(wiring).map(([name, handler]) => [name,
		name === "onSessionShutdown" ? handler : (...args: unknown[]) => archiveGuard.run(() => (handler as (...values: unknown[]) => Promise<void>)(...args)),
	])) as unknown as ExtensionWiring;
	new PiExtensionAdapter(pi, guarded).register();
}
