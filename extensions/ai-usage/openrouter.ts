import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { UsageSourceView } from "../usage-panel/panel.ts";

export type OpenRouterUsage = { remaining: number; today: number; date: string };

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const amount = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0;

async function request(path: "key" | "credits", key: string): Promise<Record<string, unknown>> {
	let response: Response;
	try {
		response = await fetch(`https://openrouter.ai/api/v1/${path}`, {
			headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
		});
	} catch {
		throw new Error("连接 OpenRouter 用量接口失败或超时，请检查网络后重试");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(response.status === 401 ? "OpenRouter API Key 无效或已过期（HTTP 401）"
			: response.status === 403 ? `OpenRouter 权限不足（HTTP 403）：当前 Key 无法读取 ${path === "credits" ? "账户余额" : "Key 用量"}，请检查账户权限；不会保存或替换凭据`
			: `OpenRouter 用量查询失败（HTTP ${response.status}）`);
	}
	const body: unknown = await response.json().catch(() => { throw new Error("OpenRouter 用量接口未返回有效 JSON"); });
	if (!record(body) || !record(body.data)) throw new Error("OpenRouter 用量接口响应格式已变化");
	return body.data;
}

export async function queryUsage(key: string): Promise<OpenRouterUsage> {
	if (!/^[\x21-\x7e]+$/.test(key)) throw new Error("API Key 不能为空或包含空白、控制字符");
	const usage = await request("key", key);
	if (usage.is_management_key === true || usage.is_provisioning_key === true) {
		throw new Error("请提供用于推理的普通 API Key；Management Key 的今日消费不代表推理 Key 的用量");
	}
	if (!amount(usage.usage_daily)) throw new Error("OpenRouter 未返回有效的今日 Key 消费，不能当作 0");
	const date = new Date().toISOString().slice(0, 10);
	// 官方文档要求 Management Key，但普通 Key 实测也可读；以实际响应为准，403 必须明确报错。
	const credits = await request("credits", key);
	if (!amount(credits.total_credits) || !amount(credits.total_usage)) {
		throw new Error("OpenRouter 未返回有效的账户余额数据");
	}
	return { remaining: credits.total_credits - credits.total_usage, today: usage.usage_daily, date };
}

export function openrouterView(usage: OpenRouterUsage): UsageSourceView {
	const usd = (value: number) => `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(4)}`;
	return {
		id: "openrouter", label: "OpenRouter", detail: "USD",
		metrics: [
			{ kind: "stat", label: "账户余额", value: usd(usage.remaining), tone: usage.remaining > 0 ? "success" : "warning" },
			{ kind: "field", label: "今日消费", value: usd(usage.today) },
			{ kind: "note", tone: "dim", text: `${usage.date} · UTC 00:00 起` },
			{ kind: "note", tone: "dim", text: "今日消费仅限当前 API Key，不含外部 BYOK 推理费用。" },
		],
	};
}

export async function openrouterUsage(registry: Pick<ModelRegistry, "getApiKeyForProvider">): Promise<UsageSourceView> {
	const key = await registry.getApiKeyForProvider("openrouter").catch(() => {
		throw new Error("无法读取 OpenRouter API Key，请检查配置或执行 /login openrouter");
	});
	if (!key) {
		return { id: "openrouter", label: "OpenRouter", metrics: [
			{ kind: "note", tone: "warning", text: "未登录" },
			{ kind: "note", tone: "dim", text: "在 ~/.pi/agent/models.json 的 providers.openrouter.apiKey 填入 API Key（或执行 /login openrouter）后重试" },
		] };
	}
	return openrouterView(await queryUsage(key));
}
