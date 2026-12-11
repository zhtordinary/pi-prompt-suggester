import {
	DEFAULT_PROJECT_BACKGROUND_MAX_CHARS,
	type CompactProjectBackground,
	type SuggestionPromptContext,
} from "../app/services/prompt-context-builder.js";

function renderChangedExamples(
	examples: Array<{ suggestedPrompt: string; actualUserPrompt: string }>,
): string {
	if (examples.length === 0) return "RecentUserCorrections:\n(none)";
	return `RecentUserCorrections:\n${examples
		.map(
			(example) =>
				`- instead of ${JSON.stringify(example.suggestedPrompt)}\n  the user wrote: ${JSON.stringify(example.actualUserPrompt)}`,
		)
		.join("\n")}`;
}

function renderRecentTurns(context: SuggestionPromptContext): string {
	if (context.recentTurns.length === 0) return "(none)";
	return context.recentTurns
		.map(
			(turn, index) =>
				`Turn ${index + 1} (most recent first):\nUser:\n${turn.userText || "(empty)"}\nAssistant:\n${turn.assistantText || "(empty)"}`,
		)
		.join("\n\n");
}

function renderProjectBackground(
	background: CompactProjectBackground | null,
	relevantKeyFiles: SuggestionPromptContext["relevantKeyFiles"],
): string {
	const lines = background
		? ([
				["ProjectIntent", background.projectIntentSummary],
				["Objectives", background.objectivesSummary],
				["Constraints", background.constraintsSummary],
				["PrinciplesAndGuidelines", background.principlesGuidelinesSummary],
				["ImplementationStatus", background.implementationStatusSummary],
				["TopObjectives", background.topObjectives.join("; ")],
				["ConstraintItems", background.constraints.join("; ")],
			] as const)
				.filter(([, value]) => value.trim())
				.map(([label, value]) => `${label}: ${value}`)
		: [];
	const keyFilesBlock = relevantKeyFiles.length > 0
		? `RelevantKeyFiles (matched to current turn):\n${relevantKeyFiles
				.map((file) => `- ${file.path} [${file.category}]: ${file.whyImportant}`)
				.join("\n")}`
		: "";
	const prose = lines.join("\n");
	if (!prose && !keyFilesBlock) return "(none)";
	if (!keyFilesBlock) {
		return prose.length <= DEFAULT_PROJECT_BACKGROUND_MAX_CHARS
			? prose
			: `${prose.slice(0, DEFAULT_PROJECT_BACKGROUND_MAX_CHARS - 1)}…`;
	}
	const maxProseChars = Math.max(0, DEFAULT_PROJECT_BACKGROUND_MAX_CHARS - keyFilesBlock.length - (prose ? 1 : 0));
	const fittedProse = prose.length <= maxProseChars
		? prose
		: maxProseChars <= 1
			? ""
			: `${prose.slice(0, maxProseChars - 1)}…`;
	const rendered = [fittedProse, keyFilesBlock].filter(Boolean).join("\n");
	if (rendered.length <= DEFAULT_PROJECT_BACKGROUND_MAX_CHARS) return rendered;
	return `${rendered.slice(0, DEFAULT_PROJECT_BACKGROUND_MAX_CHARS - 1)}…`;
}

export function renderSuggestionPrompt(context: SuggestionPromptContext): string {
	return `Write the next message the user would most likely send in this pi session.

Return only the user's message text.
Do not explain.
Do not describe the instructions you were given.
If no plausible next user message is clear, return exactly ${context.noSuggestionToken}.

Priority 1: Current Turn (Highest Priority)
CurrentUserPrompt:
${context.currentUserPrompt || "(empty)"}

LatestAssistantTurn:
\`\`\`
${context.latestAssistantTurn || "(empty)"}
\`\`\`

TurnStatus:
${context.turnStatus}

AbortContext:
${context.abortContextNote ?? "(none)"}

UnresolvedQuestions:
${context.unresolvedQuestions.length > 0 ? context.unresolvedQuestions.map((item) => `- ${item}`).join("\n") : "(none)"}

ToolSignals:
${context.toolSignals.length > 0 ? context.toolSignals.map((signal) => `- ${signal}`).join("\n") : "(none)"}

TouchedFiles:
${context.touchedFiles.length > 0 ? context.touchedFiles.map((file) => `- ${file}`).join("\n") : "(none)"}

Priority 2: Recent Conversation
RecentTurns (most recent first):
${renderRecentTurns(context)}

EarlierUserPrompts:
${context.earlierUserPrompts.length > 0 ? context.earlierUserPrompts.map((prompt) => `- ${prompt}`).join("\n") : "(none)"}

${renderChangedExamples(context.recentChanged)}${context.customInstruction.trim()
		? `\n\nAdditional user preference:\n${context.customInstruction.trim()}`
		: ""}

Priority 3: Project Background (Low-Priority Reference Only)
${renderProjectBackground(context.projectBackground, context.relevantKeyFiles)}

Guidance:
- Use the current user question and the latest visible AI reply as the primary evidence for the next message.
- The current turn has higher priority than Recent Conversation and Project Background.
- Project Background is only a low-priority reference. It must not override, redirect, or outweigh the current user question or latest AI reply.
- Stay close to the user's recent style and current trajectory.
- If AbortContext is present, assume the user intentionally interrupted the previous execution.
- Learn from RecentUserCorrections: avoid repeating directions the user moved away from.
- If the latest assistant message proposed a next step and it fits, a short reply like "Yes.", "Go ahead.", or "Proceed." is often best.
- Only add more text when it adds new information such as a constraint, correction, or emphasis.
- Do not restate, summarize, or paraphrase the assistant's proposal unless repeating a small part is necessary to add that new information.
- If nothing new needs to be added, prefer affirmation only.
- If the assistant's direction clearly conflicts with the user's recent behavior, write a natural pivot instead.
- Keep the result under ${context.maxSuggestionChars} characters. Prefer fewer when possible.`;
}
