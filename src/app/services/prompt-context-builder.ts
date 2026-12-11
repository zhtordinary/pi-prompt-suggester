import type { PromptSuggesterConfig } from "../../config/types.js";
import type { SeedArtifact, SeedKeyFile } from "../../domain/seed.js";
import type {
	ConversationTurn,
	RelevantKeyFile,
	SuggestionContextSummary,
	TurnContext,
} from "../../domain/suggestion.js";
import type { SteeringSlice } from "../../domain/steering.js";

export const DEFAULT_MAX_RECENT_TURNS = 3;
export const DEFAULT_MAX_EARLIER_USER_PROMPTS = 4;
export const DEFAULT_EARLIER_USER_PROMPTS_MAX_CHARS = 1200;
export const DEFAULT_RECENT_USER_PROMPT_MAX_CHARS = 500;
export const DEFAULT_RECENT_ASSISTANT_TURN_MAX_CHARS = 1200;
export const DEFAULT_RECENT_TURNS_MAX_CHARS = 4500;
export const DEFAULT_CURRENT_USER_PROMPT_MAX_CHARS = 2000;
export const DEFAULT_PROJECT_BACKGROUND_MAX_CHARS = 1800;
export const DEFAULT_PROJECT_BACKGROUND_FIELD_MAX_CHARS = 500;
export const DEFAULT_MAX_RELEVANT_KEY_FILES = 3;
export const DEFAULT_RELEVANT_KEY_FILES_MAX_CHARS = 360;
export const DEFAULT_RELEVANT_KEY_FILE_WHY_MAX_CHARS = 120;

const GENERIC_FILENAMES = new Set([
	"readme.md",
	"package.json",
	"package-lock.json",
	"index.ts",
	"index.tsx",
	"index.js",
	"index.mjs",
	"types.ts",
	"schema.ts",
	"config.json",
	"route.ts",
	"agents.md",
	"context.md",
	"changelog.md",
	"license",
]);

const GENERIC_STEMS = new Set([
	"readme",
	"package",
	"package-lock",
	"index",
	"types",
	"schema",
	"config",
	"route",
	"routes",
	"agents",
	"context",
	"models",
	"sessions",
	"client",
	"server",
	"adapter",
	"loader",
	"state",
	"usage",
	"utils",
	"helper",
	"helpers",
	"shared",
	"display",
	"common",
	"layout",
	"styles",
	"error",
	"errors",
	"events",
	"store",
	"storage",
]);

function truncate(value: string, maxChars: number): string {
	const normalized = value.trim();
	if (maxChars <= 0) return "";
	if (normalized.length <= maxChars) return normalized;
	if (maxChars === 1) return "…";
	return `${normalized.slice(0, maxChars - 1)}…`;
}

function normalizeForDeduplication(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

export function sanitizeSummaryPreview(value: string | undefined, maxChars: number = 140): string | undefined {
	if (!value) return undefined;
	const redacted = value
		.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
		.replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
		.replace(/((?:api[-_ ]?key|authorization|token|password|secret)\s*[:=]\s*)(?!(?:Bearer)\b)["']?[^,\s"']+/gi, "$1[redacted]")
		.replace(/([?&](?:api[_-]?key|token|access_token)=)[^&\s]+/gi, "$1[redacted]")
		.replace(/\s+/g, " ")
		.trim();
	if (!redacted) return undefined;
	return truncate(redacted, maxChars);
}

function normalizePathValue(value: string): string {
	return value
		.trim()
		.replace(/^@/, "")
		.replace(/^\.\//, "")
		.replaceAll("\\", "/")
		.replace(/\/+$/, "")
		.toLowerCase();
}

function pathBasename(normalizedPath: string): string {
	const index = normalizedPath.lastIndexOf("/");
	return index >= 0 ? normalizedPath.slice(index + 1) : normalizedPath;
}

function pathParentDir(normalizedPath: string): string {
	const index = normalizedPath.lastIndexOf("/");
	return index > 0 ? normalizedPath.slice(0, index) : "";
}

function pathStem(basename: string): string {
	const dotIndex = basename.lastIndexOf(".");
	return dotIndex > 0 ? basename.slice(0, dotIndex) : basename;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(haystackLower: string, tokenLower: string): boolean {
	if (!tokenLower) return false;
	if (/[^\x00-\x7f]/.test(tokenLower)) {
		return haystackLower.includes(tokenLower);
	}
	const pattern = new RegExp(`(?:^|[^a-z0-9_])${escapeRegExp(tokenLower)}(?:$|[^a-z0-9_])`, "i");
	return pattern.test(haystackLower);
}

function extractSpecificWhyTokens(whyImportant: string): string[] {
	const tokens = new Set<string>();
	for (const match of whyImportant.matchAll(/`([^`]{3,64})`/g)) {
		const candidate = match[1].trim().toLowerCase();
		if (candidate && !GENERIC_STEMS.has(candidate) && !GENERIC_FILENAMES.has(candidate)) {
			tokens.add(candidate);
		}
	}
	for (const raw of whyImportant.split(/[\s,;:()[\]{}"'“”‘’<>，。；：（）【】]+/)) {
		const token = raw.trim();
		if (token.length < 4) continue;
		const lower = token.toLowerCase();
		if (GENERIC_STEMS.has(lower) || GENERIC_FILENAMES.has(lower)) continue;
		const hasDigit = /\d/.test(token);
		const hasTechPunct = /[/_.-]/.test(token);
		const isCamelCase = /[a-z][A-Z]/.test(token);
		if (hasDigit || hasTechPunct || isCamelCase) {
			tokens.add(lower);
		}
	}
	return Array.from(tokens);
}

function matchPathAgainstTouched(
	keyPath: string,
	keyBase: string,
	keyDir: string,
	touchedPaths: string[],
	prefix: "touched" | "recent_touched",
	weights: { exact: number; basename: number; dir: number },
): { score: number; reason?: string } {
	let bestScore = 0;
	let bestReason: string | undefined;
	for (const touched of touchedPaths) {
		if (!touched) continue;
		if (touched === keyPath || touched.endsWith(`/${keyPath}`) || keyPath.endsWith(`/${touched}`)) {
			if (weights.exact > bestScore) {
				bestScore = weights.exact;
				bestReason = `${prefix}_exact`;
			}
			continue;
		}
		const touchedBase = pathBasename(touched);
		if (touchedBase && touchedBase === keyBase && !GENERIC_FILENAMES.has(keyBase)) {
			if (weights.basename > bestScore) {
				bestScore = weights.basename;
				bestReason = `${prefix}_basename`;
			}
			continue;
		}
		const touchedDir = pathParentDir(touched);
		if (
			keyDir &&
			touchedDir &&
			keyDir.includes("/") &&
			touchedDir.includes("/") &&
			touchedDir === keyDir
		) {
			if (weights.dir > bestScore) {
				bestScore = weights.dir;
				bestReason = `${prefix}_dir`;
			}
		}
	}
	return { score: bestScore, reason: bestReason };
}

export function selectRelevantKeyFiles(
	turn: TurnContext,
	recentTurns: ConversationTurn[],
	seed: SeedArtifact | null,
): RelevantKeyFile[] {
	if (!seed || seed.keyFiles.length === 0) return [];

	const currentTouched = turn.touchedFiles.map(normalizePathValue).filter(Boolean);
	const recentTouched = (turn.recentTouchedFiles ?? []).map(normalizePathValue).filter(Boolean);
	const corpusLower = [
		turn.currentUserPrompt ?? "",
		turn.assistantText,
		...turn.toolSignals,
		...recentTurns.map((entry) => `${entry.userText}\n${entry.assistantText}`),
	]
		.join("\n")
		.toLowerCase();

	const scored: Array<{ file: SeedKeyFile; index: number; score: number; matchReasons: string[] }> = [];
	seed.keyFiles.forEach((file, index) => {
		const keyPath = normalizePathValue(file.path);
		if (!keyPath) return;
		const keyBase = pathBasename(keyPath);
		const keyDir = pathParentDir(keyPath);
		const keyStem = pathStem(keyBase);

		let score = 0;
		const matchReasons: string[] = [];

		const currentMatch = matchPathAgainstTouched(keyPath, keyBase, keyDir, currentTouched, "touched", {
			exact: 100,
			basename: 60,
			dir: 25,
		});
		if (currentMatch.score > 0 && currentMatch.reason) {
			score += currentMatch.score;
			matchReasons.push(currentMatch.reason);
		} else {
			const recentMatch = matchPathAgainstTouched(keyPath, keyBase, keyDir, recentTouched, "recent_touched", {
				exact: 75,
				basename: 45,
				dir: 15,
			});
			if (recentMatch.score > 0 && recentMatch.reason) {
				score += recentMatch.score;
				matchReasons.push(recentMatch.reason);
			}
		}

		if (keyPath.length >= 5 && corpusLower.includes(keyPath)) {
			score += 80;
			matchReasons.push("mentioned_path");
		} else if (keyBase.length >= 5 && !GENERIC_FILENAMES.has(keyBase) && containsToken(corpusLower, keyBase)) {
			score += 50;
			matchReasons.push("mentioned_file");
		} else if (
			keyStem.length >= 6 &&
			!GENERIC_STEMS.has(keyStem) &&
			containsToken(corpusLower, keyStem)
		) {
			score += 30;
			matchReasons.push("mentioned_identifier");
		}

		const whyTokens = extractSpecificWhyTokens(file.whyImportant ?? "");
		const matchedWhy = whyTokens.filter((token) => containsToken(corpusLower, token));
		if (matchedWhy.length > 0) {
			score += Math.min(40, matchedWhy.length * 20);
			matchReasons.push(`matched_why:${matchedWhy.slice(0, 2).join(",")}`);
		}

		if (score > 0) {
			scored.push({ file, index, score, matchReasons });
		}
	});

	scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));

	const selected: RelevantKeyFile[] = [];
	let remainingChars = DEFAULT_RELEVANT_KEY_FILES_MAX_CHARS;
	for (const entry of scored) {
		if (selected.length >= DEFAULT_MAX_RELEVANT_KEY_FILES || remainingChars <= 0) break;
		const prefix = `- ${entry.file.path} [${entry.file.category}]: `;
		const maxWhy = Math.min(DEFAULT_RELEVANT_KEY_FILE_WHY_MAX_CHARS, remainingChars - prefix.length);
		if (maxWhy < 12 && selected.length > 0) break;
		const whyImportant = truncate(entry.file.whyImportant || entry.file.category, Math.max(12, maxWhy));
		const lineLength = prefix.length + whyImportant.length + 1;
		if (lineLength > remainingChars && selected.length > 0) break;
		remainingChars -= lineLength;
		selected.push({
			path: entry.file.path,
			category: entry.file.category,
			whyImportant,
			score: entry.score,
			matchReasons: entry.matchReasons,
		});
	}
	return selected;
}

export interface CompactProjectBackground {
	projectIntentSummary: string;
	objectivesSummary: string;
	constraintsSummary: string;
	principlesGuidelinesSummary: string;
	implementationStatusSummary: string;
	topObjectives: string[];
	constraints: string[];
}

export interface SuggestionPromptContext {
	currentUserPrompt: string;
	latestAssistantTurn: string;
	turnStatus: TurnContext["status"];
	abortContextNote?: string;
	unresolvedQuestions: string[];
	toolSignals: string[];
	touchedFiles: string[];
	recentTurns: ConversationTurn[];
	earlierUserPrompts: string[];
	recentUserPrompts: string[];
	recentChanged: SteeringSlice["recentChanged"];
	customInstruction: string;
	projectBackground: CompactProjectBackground | null;
	relevantKeyFiles: RelevantKeyFile[];
	seedGeneratedAt?: string;
	seedSourceCommit?: string;
	totalSeedKeyFiles: number;
	omittedSeedOpenQuestionsCount: number;
	noSuggestionToken: string;
	maxSuggestionChars: number;
}

function estimateRelevantKeyFilesChars(keyFiles: RelevantKeyFile[]): number {
	if (keyFiles.length === 0) return 0;
	const header = "RelevantKeyFiles (matched to current turn):\n";
	return header.length + keyFiles.reduce(
		(sum, file) => sum + `- ${file.path} [${file.category}]: ${file.whyImportant}\n`.length,
		0,
	);
}

function buildCompactProjectBackground(seed: SeedArtifact | null, reservedChars: number = 0): CompactProjectBackground | null {
	if (!seed) return null;
	const labelOverhead = 140;
	let remaining = Math.max(400, DEFAULT_PROJECT_BACKGROUND_MAX_CHARS - reservedChars - labelOverhead);
	const take = (value: string, maxChars = DEFAULT_PROJECT_BACKGROUND_FIELD_MAX_CHARS): string => {
		if (remaining <= 0) return "";
		const result = truncate(value, Math.min(maxChars, remaining));
		remaining -= result.length;
		return result;
	};
	const takeList = (values: string[], itemLimit = 180): string[] => {
		const result: string[] = [];
		for (const value of values) {
			const item = take(value, itemLimit);
			if (!item) break;
			result.push(item);
		}
		return result;
	};
	return {
		projectIntentSummary: take(seed.projectIntentSummary, 420),
		objectivesSummary: take(seed.objectivesSummary, 260),
		constraintsSummary: take(seed.constraintsSummary, 240),
		principlesGuidelinesSummary: take(seed.principlesGuidelinesSummary, 220),
		implementationStatusSummary: take(seed.implementationStatusSummary, 220),
		topObjectives: takeList(seed.topObjectives),
		constraints: takeList(seed.constraints),
	};
}

function buildRecentTurns(turn: TurnContext, config: PromptSuggesterConfig): ConversationTurn[] {
	const currentPrompt = normalizeForDeduplication(turn.currentUserPrompt ?? "");
	const source = (turn.recentTurns ?? turn.recentUserPrompts.map((userText) => ({ userText, assistantText: "" })))
		.filter((entry) => normalizeForDeduplication(entry.userText) !== currentPrompt);
	const seen = new Set<string>();
	const recent: ConversationTurn[] = [];
	let remaining = DEFAULT_RECENT_TURNS_MAX_CHARS;
	const userLimit = Math.min(config.suggestion.maxRecentUserPromptChars, DEFAULT_RECENT_USER_PROMPT_MAX_CHARS);
	const assistantLimit = Math.min(config.suggestion.maxAssistantTurnChars, DEFAULT_RECENT_ASSISTANT_TURN_MAX_CHARS);

	for (const entry of source) {
		if (recent.length >= DEFAULT_MAX_RECENT_TURNS || remaining <= 0) break;
		const identity = `${normalizeForDeduplication(entry.userText)}\u0000${normalizeForDeduplication(entry.assistantText)}`;
		if (seen.has(identity)) continue;
		seen.add(identity);
		const userText = truncate(entry.userText, Math.min(userLimit, remaining));
		remaining -= userText.length;
		const assistantText = truncate(entry.assistantText, Math.min(assistantLimit, Math.max(0, remaining)));
		remaining -= assistantText.length;
		recent.push({ userText, assistantText });
	}
	return recent;
}

function buildEarlierUserPrompts(turn: TurnContext, recentTurns: ConversationTurn[], config: PromptSuggesterConfig): string[] {
	const currentPrompt = normalizeForDeduplication(turn.currentUserPrompt ?? "");
	const recentTurnPrompts = new Set(
		recentTurns.map((entry) => normalizeForDeduplication(entry.userText)).filter(Boolean),
	);
	const seen = new Set<string>();
	const prompts: string[] = [];
	const maxItems = Math.min(config.suggestion.maxRecentUserPrompts, DEFAULT_MAX_EARLIER_USER_PROMPTS);
	let remaining = DEFAULT_EARLIER_USER_PROMPTS_MAX_CHARS;
	const perItemLimit = Math.min(config.suggestion.maxRecentUserPromptChars, DEFAULT_RECENT_USER_PROMPT_MAX_CHARS);

	for (const value of [
		...(turn.earlierUserPrompts ?? []),
		...turn.recentUserPrompts,
	]) {
		if (prompts.length >= maxItems || remaining <= 0) break;
		const normalized = normalizeForDeduplication(value);
		if (!normalized || normalized === currentPrompt || recentTurnPrompts.has(normalized) || seen.has(normalized)) {
			continue;
		}
		seen.add(normalized);
		const truncated = truncate(value, Math.min(perItemLimit, remaining));
		if (!truncated) continue;
		remaining -= truncated.length;
		prompts.push(truncated);
	}
	return prompts;
}

export function estimateCompactBackgroundChars(background: CompactProjectBackground | null, keyFiles: RelevantKeyFile[]): number {
	let chars = 0;
	if (background) {
		for (const value of [
			background.projectIntentSummary,
			background.objectivesSummary,
			background.constraintsSummary,
			background.principlesGuidelinesSummary,
			background.implementationStatusSummary,
			background.topObjectives.join("; "),
			background.constraints.join("; "),
		]) {
			chars += value.trim().length;
		}
	}
	chars += estimateRelevantKeyFilesChars(keyFiles);
	return chars;
}

export function buildSuggestionContextSummary(params: {
	turn: TurnContext;
	seed: SeedArtifact | null;
	steering: SteeringSlice;
	config: PromptSuggesterConfig;
	promptContext?: SuggestionPromptContext;
	promptChars?: number;
	requestedStrategy?: PromptSuggesterConfig["suggestion"]["strategy"];
	strategy?: PromptSuggesterConfig["suggestion"]["strategy"];
}): SuggestionContextSummary {
	const promptContext = params.promptContext ?? new PromptContextBuilder(params.config).build(params.turn, params.seed, params.steering, params.config);
	const requestedStrategy = params.requestedStrategy ?? params.config.suggestion.strategy;
	const strategy = params.strategy ?? "compact";
	return {
		capturedAt: new Date().toISOString(),
		turnId: params.turn.turnId,
		turnStatus: params.turn.status,
		outcome: "no_suggestion",
		requestedStrategy,
		strategy,
		promptChars: params.promptChars,
		layer1: {
			currentUserPromptPreview: sanitizeSummaryPreview(promptContext.currentUserPrompt, 140),
			currentUserPromptChars: promptContext.currentUserPrompt.length,
			latestAssistantTurnPreview: sanitizeSummaryPreview(promptContext.latestAssistantTurn, 160),
			latestAssistantTurnChars: promptContext.latestAssistantTurn.length,
			unresolvedQuestions: promptContext.unresolvedQuestions.map((item) => sanitizeSummaryPreview(item, 100) ?? item),
			toolSignalsCount: promptContext.toolSignals.length,
			toolSignals: promptContext.toolSignals.slice(0, 6),
			touchedFiles: promptContext.touchedFiles,
			hasAbortContext: Boolean(promptContext.abortContextNote),
		},
		layer2: {
			recentTurnsCount: promptContext.recentTurns.length,
			recentTurnsPreview: promptContext.recentTurns.map((entry) => ({
				userPreview: sanitizeSummaryPreview(entry.userText, 80) ?? "(empty)",
				assistantPreview: sanitizeSummaryPreview(entry.assistantText, 80) ?? "(empty)",
			})),
			earlierUserPromptsCount: promptContext.earlierUserPrompts.length,
			earlierUserPromptsPreview: promptContext.earlierUserPrompts.map(
				(item) => sanitizeSummaryPreview(item, 80) ?? "(empty)",
			),
			recentChangedCount: promptContext.recentChanged.length,
			hasCustomInstruction: Boolean(promptContext.customInstruction.trim()),
		},
		layer3: {
			hasSeed: Boolean(params.seed),
			seedGeneratedAt: promptContext.seedGeneratedAt,
			seedSourceCommit: promptContext.seedSourceCommit,
			backgroundChars: estimateCompactBackgroundChars(promptContext.projectBackground, promptContext.relevantKeyFiles),
			totalSeedKeyFiles: promptContext.totalSeedKeyFiles,
			selectedKeyFiles: promptContext.relevantKeyFiles.map((file) => ({
				path: file.path,
				category: file.category,
				score: file.score,
				matchReasons: file.matchReasons,
			})),
			omittedSeedOpenQuestionsCount: promptContext.omittedSeedOpenQuestionsCount,
		},
	};
}

export class PromptContextBuilder {
	public constructor(private readonly config: PromptSuggesterConfig) {}

	public build(
		turn: TurnContext,
		seed: SeedArtifact | null,
		steering: SteeringSlice,
		overrideConfig?: PromptSuggesterConfig,
	): SuggestionPromptContext {
		const config = overrideConfig ?? this.config;
		const recentTurns = buildRecentTurns(turn, config);
		const earlierUserPrompts = buildEarlierUserPrompts(turn, recentTurns, config);
		const relevantKeyFiles = selectRelevantKeyFiles(turn, recentTurns, seed);
		const reservedKeyFilesChars = estimateRelevantKeyFilesChars(relevantKeyFiles);
		return {
			currentUserPrompt: truncate(
				turn.currentUserPrompt ?? "",
				Math.max(config.suggestion.maxRecentUserPromptChars, DEFAULT_CURRENT_USER_PROMPT_MAX_CHARS),
			),
			latestAssistantTurn: truncate(turn.assistantText, config.suggestion.maxAssistantTurnChars),
			turnStatus: turn.status,
			abortContextNote: turn.abortContextNote
				? truncate(turn.abortContextNote, config.suggestion.maxAbortContextChars)
				: undefined,
			unresolvedQuestions: turn.unresolvedQuestions
				.slice(0, config.suggestion.maxUnresolvedQuestions)
				.map((question) => truncate(question, config.suggestion.maxAssistantTurnChars)),
			toolSignals: turn.toolSignals
				.slice(0, config.suggestion.maxToolSignals)
				.map((signal) => truncate(signal, config.suggestion.maxToolSignalChars)),
			touchedFiles: turn.touchedFiles.slice(0, config.suggestion.maxTouchedFiles),
			recentTurns,
			earlierUserPrompts,
			recentUserPrompts: earlierUserPrompts,
			recentChanged: steering.recentChanged.slice(0, config.steering.maxChangedExamples),
			customInstruction: truncate(config.suggestion.customInstruction, 600),
			projectBackground: buildCompactProjectBackground(seed, reservedKeyFilesChars),
			relevantKeyFiles,
			seedGeneratedAt: seed?.generatedAt,
			seedSourceCommit: seed?.sourceCommit,
			totalSeedKeyFiles: seed?.keyFiles.length ?? 0,
			omittedSeedOpenQuestionsCount: seed?.openQuestions.length ?? 0,
			noSuggestionToken: config.suggestion.noSuggestionToken,
			maxSuggestionChars: config.suggestion.maxSuggestionChars,
		};
	}
}
