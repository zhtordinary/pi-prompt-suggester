import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
	AgentEndEvent,
	AgentSettledEvent,
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	InputEvent,
	SessionStartEvent,
	SessionTreeEvent,
} from "@earendil-works/pi-coding-agent";
import type { TurnContext } from "../../domain/suggestion.js";
import { buildAbortedTurnContext, buildTurnContext } from "../../app/services/conversation-signals.js";
import { ignoreStaleExtensionContextAsync } from "./stale-context.js";

export interface ExtensionWiring {
	onSessionStart: (ctx: ExtensionContext) => Promise<void>;
	onSessionShutdown: (ctx: ExtensionContext) => Promise<void>;
	onAgentEnd: (turn: ReturnType<typeof buildTurnContext>, ctx: ExtensionContext) => Promise<void>;
	onAgentSettled?: (event: AgentSettledEvent, ctx: ExtensionContext) => void;
	onUserSubmit: (event: InputEvent, ctx: ExtensionContext) => Promise<void>;
	onReseedCommand: (ctx: ExtensionCommandContext) => Promise<void>;
	onStatusCommand: (ctx: ExtensionCommandContext) => Promise<void>;
	onContextCommand?: (ctx: ExtensionCommandContext) => Promise<void>;
	onModelCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onThinkingCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onConfigCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onInstructionCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onVariantCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onAbCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	onSettingsUiCommand: (ctx: ExtensionCommandContext) => Promise<void>;
	onSeedTraceCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

async function handleSessionEvent(
	ctx: ExtensionContext,
	handler: (ctx: ExtensionContext) => Promise<void>,
): Promise<void> {
	await handler(ctx);
}

function buildAbortedFallbackTurn(sourceLeafId: string, branchMessages: AgentMessage[]): TurnContext {
	return buildAbortedTurnContext({
		turnId: sourceLeafId,
		sourceLeafId,
		branchMessages,
	});
}

export class PiExtensionAdapter {
	public constructor(
		private readonly pi: ExtensionAPI,
		private readonly wiring: ExtensionWiring,
	) {}

	public register(): void {
		this.pi.on("session_start", async (_event: SessionStartEvent, ctx) => {
			await ignoreStaleExtensionContextAsync(() => handleSessionEvent(ctx, this.wiring.onSessionStart));
		});
		this.pi.on("session_tree", async (_event: SessionTreeEvent, ctx) => {
			await ignoreStaleExtensionContextAsync(() => handleSessionEvent(ctx, this.wiring.onSessionStart));
		});
		this.pi.on("session_shutdown", async (_event, ctx) => {
			await ignoreStaleExtensionContextAsync(() => this.wiring.onSessionShutdown(ctx));
		});

		this.pi.on("agent_end", (event: AgentEndEvent, ctx) => {
			if (!ctx.hasUI) return;
			// Suggestions are auxiliary post-processing. Do not hold Pi's
			// agent_end → agent_settled transition open while the model runs.
			queueMicrotask(() => {
				void ignoreStaleExtensionContextAsync(async () => {
					const branchEntries = ctx.sessionManager.getBranch();
					const branchMessages = branchEntries
						.filter((entry): entry is typeof branchEntries[number] & { type: "message" } => entry.type === "message")
						.map((entry) => entry.message);
					const sourceLeafId = ctx.sessionManager.getLeafId() ?? `turn-${Date.now()}`;
					const turn = buildTurnContext({
						turnId: sourceLeafId,
						sourceLeafId,
						messagesFromPrompt: event.messages,
						branchMessages,
						occurredAt: new Date().toISOString(),
					});
					if (turn) {
						await this.wiring.onAgentEnd(turn, ctx);
						return;
					}

					if (event.messages.length === 0) {
						await this.wiring.onAgentEnd(buildAbortedFallbackTurn(sourceLeafId, branchMessages), ctx);
					}
				}).catch((error) => {
					console.error("[pi-prompt-suggester] background agent_end failed:", error instanceof Error ? error.message : String(error));
				});
			});
		});

		this.pi.on("agent_settled", (event: AgentSettledEvent, ctx) => {
			try {
				this.wiring.onAgentSettled?.(event, ctx);
			} catch (error) {
				console.error("[pi-prompt-suggester] agent_settled cleanup failed:", error instanceof Error ? error.message : String(error));
			}
		});

		this.pi.on("input", async (event: InputEvent, ctx) => {
			await ignoreStaleExtensionContextAsync(() => this.wiring.onUserSubmit(event, ctx));
			return { action: "continue" };
		});

		this.pi.registerCommand("suggesterSettings", {
			description: "Interactive suggester settings menu",
			handler: async (_args, ctx) => {
				await this.wiring.onSettingsUiCommand(ctx);
			},
		});

		this.pi.registerCommand("suggester", {
			description:
				"suggester controls: status | context | reseed | model | thinking | instruction | variant | ab | config | seed-trace [limit]",
			handler: async (args, ctx) => {
				const trimmed = args.trim();
				const [subcommand, ...rest] = trimmed.length > 0 ? trimmed.split(/\s+/) : ["status"];
				if (subcommand === "context") {
					await this.wiring.onContextCommand?.(ctx);
					return;
				}
				if (subcommand === "reseed") {
					await this.wiring.onReseedCommand(ctx);
					return;
				}
				if (subcommand === "model") {
					await this.wiring.onModelCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "thinking") {
					await this.wiring.onThinkingCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "config") {
					await this.wiring.onConfigCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "instruction") {
					await this.wiring.onInstructionCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "variant") {
					await this.wiring.onVariantCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "ab") {
					await this.wiring.onAbCommand(rest.join(" "), ctx);
					return;
				}
				if (subcommand === "seed-trace") {
					await this.wiring.onSeedTraceCommand(rest.join(" "), ctx);
					return;
				}
				await this.wiring.onStatusCommand(ctx);
			},
		});
	}
}
