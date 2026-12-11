import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";

export interface ModelSelectorSpecialOption {
	value: string;
	description?: string;
}

export interface ShowModelSelectorOptions {
	title: string;
	currentValue?: string;
	specialOptions?: ModelSelectorSpecialOption[];
}

interface ModelSelectionItem {
	value: string;
	label: string;
	description?: string;
}

function isCurrentModel(model: Model<any>, currentValue: string | undefined): boolean {
	if (!currentValue) return false;
	return currentValue === `${model.provider}/${model.id}` || currentValue === model.id;
}

export function buildModelSelectionItems(
	models: Model<any>[],
	currentValue?: string,
	specialOptions: ModelSelectorSpecialOption[] = [],
): ModelSelectionItem[] {
	const specialItems: ModelSelectionItem[] = specialOptions.map((option) => ({
		value: option.value,
		label: option.value,
		description: option.description,
	}));

	const modelItems = [...models]
		.sort((a, b) => {
			const aCurrent = isCurrentModel(a, currentValue);
			const bCurrent = isCurrentModel(b, currentValue);
			if (aCurrent !== bCurrent) return aCurrent ? -1 : 1;
			return `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`);
		})
		.map((model) => ({
			value: `${model.provider}/${model.id}`,
			label: `${model.provider}/${model.id}`,
			description: [model.name, isCurrentModel(model, currentValue) ? "current setting" : undefined].filter(Boolean).join(" • ") || undefined,
		}));

	return [...specialItems, ...modelItems];
}

export async function showModelSelector(
	ctx: ExtensionCommandContext,
	options: ShowModelSelectorOptions,
): Promise<string | undefined> {
	const items = buildModelSelectionItems(
		await ctx.modelRegistry.getAvailable(),
		options.currentValue,
		options.specialOptions,
	);
	if (items.length === 0) {
		ctx.ui.notify("No selectable models available.", "error");
		return undefined;
	}

	return await ctx.ui.select(
		`${options.title} (current: ${options.currentValue ?? "(none)"})`,
		items.map((item) => item.value),
	);
}
