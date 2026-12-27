import type { ExtensionAPI, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { UsageScreen, type UsageSourceView } from "../usage-panel/panel.ts";
import { claudeUsages } from "./claude.ts";
import { cursorUsage } from "./cursor.ts";
import { deepseekUsage } from "./deepseek.ts";
import { gptUsages } from "./gpt.ts";
import { openrouterUsage } from "./openrouter.ts";

type Registry = Pick<ModelRegistry, "getProviderAuth" | "getProviderAuthStatus" | "getApiKeyForProvider">;
type Source = { label: string; load(registry: Registry): Promise<UsageSourceView[]> };

export const SOURCES: readonly Source[] = [
	{ label: "Cursor", load: async registry => [await cursorUsage(registry)] },
	{ label: "GPT / Codex", load: gptUsages },
	{ label: "Claude Code", load: claudeUsages },
	{ label: "OpenRouter", load: async registry => [await openrouterUsage(registry)] },
	{ label: "DeepSeek", load: async registry => [await deepseekUsage(registry)] },
];

export async function collectSources(registry: Registry, sources: readonly Source[] = SOURCES): Promise<UsageSourceView[]> {
	const settled = await Promise.allSettled(sources.map(async source => source.load(registry)));
	return settled.flatMap((outcome, index): UsageSourceView[] => outcome.status === "fulfilled" ? outcome.value : [{
		id: sources[index].label,
		label: sources[index].label,
		metrics: [{ kind: "note", tone: "error", text: outcome.reason instanceof Error ? outcome.reason.message : "查询失败，请稍后重试" }],
	}]);
}

export default function (pi: ExtensionAPI) {
	pi.registerCommand("ai-usage", {
		description: "查看 Cursor / ChatGPT / Claude Code / OpenRouter / DeepSeek 用量与余额；未登录的来源提示登录方式",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("请在 Pi 交互界面运行 /ai-usage", "error");
				return;
			}
			// The panel opens at once and queries from inside, so a slow source can be cancelled with Esc.
			const load = async () => ({ sources: await collectSources(ctx.modelRegistry), updated: new Date() });
			await ctx.ui.custom<void>((tui, theme, _keys, done) => new UsageScreen(undefined, theme, () => done(), tui, load), {
				overlay: true,
				overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 },
			});
		},
	});
}
