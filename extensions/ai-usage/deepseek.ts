import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { plainText, type Metric, type UsageSourceView } from "../usage-panel/panel.ts";

const BALANCE_URL = "https://api.deepseek.com/user/balance";

export type DeepseekBalance = {
	isAvailable: boolean;
	currency: string;
	total?: number;
	granted?: number;
	toppedUp?: number;
};

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function amount(value: unknown): number | undefined {
	if (typeof value !== "string" || !/^[+-]?\d+(?:\.\d+)?$/.test(value.trim())) return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function parseDeepseekBalance(data: unknown): DeepseekBalance {
	if (!record(data) || typeof data.is_available !== "boolean" || !Array.isArray(data.balance_infos) || !data.balance_infos.length) {
		throw new Error("DeepSeek 余额接口响应格式已变化");
	}
	const balance = data.balance_infos[0];
	if (!record(balance) || typeof balance.currency !== "string" || !plainText(balance.currency).trim()) {
		throw new Error("DeepSeek 余额接口响应格式已变化");
	}
	return {
		isAvailable: data.is_available,
		currency: plainText(balance.currency),
		total: amount(balance.total_balance),
		granted: amount(balance.granted_balance),
		toppedUp: amount(balance.topped_up_balance),
	};
}

export function deepseekMetrics(balance: DeepseekBalance): Metric[] {
	const currency = plainText(balance.currency);
	const symbol = currency === "CNY" ? "¥" : currency === "USD" ? "$" : currency;
	const money = (value: number | undefined) => value === undefined ? undefined : `${symbol}${value.toFixed(2)}`;
	return [
		{ kind: "stat", label: "账户余额", value: money(balance.total), tone: balance.total !== undefined && balance.total > 0 ? "success" : "warning" },
		{ kind: "field", label: "赠送余额", value: money(balance.granted) },
		{ kind: "field", label: "充值余额", value: money(balance.toppedUp) },
		{ kind: "note", tone: "dim", text: "DeepSeek 只提供账户余额，没有公开的用量接口" },
		...(balance.isAvailable === false ? [{ kind: "note", tone: "error", text: "账户不可用：余额不足或 Key 受限" }] satisfies Metric[] : []),
	];
}

export async function deepseekUsage(registry: Pick<ModelRegistry, "getApiKeyForProvider">): Promise<UsageSourceView> {
	const key = await registry.getApiKeyForProvider("deepseek").catch(() => {
		throw new Error("无法读取 DeepSeek API Key，请检查配置或执行 /login deepseek");
	});
	if (!key) {
		return { id: "deepseek", label: "DeepSeek", metrics: [
			{ kind: "note", tone: "warning", text: "未登录" },
			{ kind: "note", tone: "dim", text: "在 ~/.pi/agent/models.json 的 providers.deepseek.apiKey 填入 API Key（或执行 /login deepseek）后重试" },
		] };
	}
	let response: Response;
	try {
		response = await fetch(BALANCE_URL, {
			method: "GET",
			headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
		});
	} catch {
		throw new Error("连接 DeepSeek 余额接口失败或超时，请检查网络后重试");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(response.status === 401 || response.status === 403
			? `DeepSeek API Key 无效或已过期（HTTP ${response.status}）`
			: `DeepSeek 余额查询失败（HTTP ${response.status}）`);
	}
	const data: unknown = await response.json().catch(() => { throw new Error("DeepSeek 余额接口未返回有效 JSON"); });
	return { id: "deepseek", label: "DeepSeek", metrics: deepseekMetrics(parseDeepseekBalance(data)) };
}
