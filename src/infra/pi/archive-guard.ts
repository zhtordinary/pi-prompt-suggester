export type ArchiveWork =
	| { status: "ready" }
	| { status: "busy"; kind: "suggester" | "seeder"; workId: string }
	| { status: "blocked"; reason: string };

/** Fence new extension work while allowing already-started work to settle. */
export class ArchiveGuard {
	private operation: { id: string; sessionId: string } | undefined;
	private readonly active = new Set<string>();

	public constructor(
		private readonly sessionId: () => string | undefined,
		private readonly observe: () => ArchiveWork,
		private readonly onHold: (held: boolean) => void,
		private readonly onUpdate?: (operation: { id: string; sessionId: string }) => void,
	) {}

	public get held(): boolean { return !!this.operation; }

	public notify(): void {
		if (!this.operation || this.active.size > 0) return;
		if (this.observe().status === "busy") return;
		this.onUpdate?.(this.operation);
	}

	public async run(work: () => Promise<void>): Promise<void> {
		if (this.operation) return;
		const id = crypto.randomUUID();
		this.active.add(id);
		try { await work(); } finally { this.active.delete(id); this.notify(); }
	}

	public handle(value: unknown): void {
		if (!value || typeof value !== "object") return;
		const event = value as { version?: unknown; action?: unknown; operationId?: unknown; sessionId?: unknown; replies?: unknown };
		if (event.version !== 1 || (event.action !== "prepare" && event.action !== "release")
			|| typeof event.operationId !== "string" || typeof event.sessionId !== "string" || !Array.isArray(event.replies)) return;
		const replies = event.replies;
		const reply = (work: ArchiveWork) => replies.push({ participant: "pi-prompt-suggester", ...work });
		if (this.sessionId() !== event.sessionId) { reply({ status: "blocked", reason: "archive_session_identity_mismatch" }); return; }
		if (this.operation && (this.operation.id !== event.operationId || this.operation.sessionId !== event.sessionId)) {
			reply({ status: "blocked", reason: "another_archive_operation" }); return;
		}
		if (event.action === "prepare") {
			this.operation = { id: event.operationId, sessionId: event.sessionId };
			this.onHold(true);
		}
		const observed = this.observe();
		const active = this.active.values().next().value as string | undefined;
		const work: ArchiveWork = observed.status === "blocked" ? observed : active
			? { status: "busy", kind: "suggester", workId: `handler:${active}` } : observed;
		if (event.action === "release" && work.status === "ready") {
			this.operation = undefined;
			this.onHold(false);
		}
		reply(work);
	}
}
