import { readStoredCredential, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { plainText, type UsageSourceView } from "../usage-panel/panel.ts";

const USAGE_URL = "https://cursor.com/api/usage-summary";

type UsageSummary = {
	membershipType?: string;
	billingCycleEnd?: string;
	individualUsage?: {
		plan?: { autoPercentUsed?: number; apiPercentUsed?: number };
		onDemand?: { enabled?: boolean };
	};
};

type Quota = { label: string; used?: number };

export type UsageView = {
	membership: string;
	quotas: Quota[];
	reset?: Date;
	onDemand?: boolean;
};

const percent = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export function parseUsage(data: UsageSummary): UsageView {
	if (!data || typeof data !== "object" || !data.individualUsage?.plan) {
		throw new Error("Cursor 用量接口响应格式已变化，请查看 https://cursor.com/dashboard/spending");
	}
	const plan = data.individualUsage.plan;
	const reset = typeof data.billingCycleEnd === "string" ? new Date(data.billingCycleEnd) : undefined;
	const enabled = data.individualUsage.onDemand?.enabled;
	return {
		membership: typeof data.membershipType === "string" ? plainText(data.membershipType) : "未提供",
		quotas: [
			{ label: "其他模型（Claude 等）", used: percent(plan.apiPercentUsed) },
			{ label: "Cursor 自有模型", used: percent(plan.autoPercentUsed) },
		],
		reset: reset && Number.isFinite(reset.getTime()) ? reset : undefined,
		onDemand: typeof enabled === "boolean" ? enabled : undefined,
	};
}

export function formatUsage(data: UsageSummary): string {
	const view = parseUsage(data);
	const quota = (used?: number) =>
		used === undefined ? "未提供" : `已用 ${used.toFixed(1)}%，剩余 ${Math.max(0, 100 - used).toFixed(1)}%`;
	return [
		`Cursor 用量 · ${view.membership}`,
		`${view.quotas[0].label}：${quota(view.quotas[0].used)}`,
		`${view.quotas[1].label}：${quota(view.quotas[1].used)}`,
		`额度重置（本地时间）：${view.reset ? view.reset.toLocaleString("zh-CN", { hour12: false }) : "未提供"}`,
		`超额按量付费：${view.onDemand === true ? "已开启" : view.onDemand === false ? "未开启" : "未提供"}`,
	].join("\n");
}

export function cursorView(view: UsageView): UsageSourceView {
	return {
		id: "cursor", label: "Cursor", detail: view.membership,
		metrics: [
			...view.quotas.map(quota => ({ kind: "quota" as const, ...quota, reset: view.reset })),
			{ kind: "field", label: "超额付费", value: view.onDemand === undefined ? undefined : view.onDemand ? "已开启" : "未开启" },
		],
	};
}

export function sessionCookie(access: string): string {
	try {
		const claims = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString());
		const userId = typeof claims.sub === "string" ? claims.sub.split("|").pop() : undefined;
		if (!userId || !/^user_[A-Za-z0-9]+$/.test(userId)) throw new Error();
		return `WorkosCursorSessionToken=${encodeURIComponent(`${userId}::${access}`)}`;
	} catch {
		throw new Error("Cursor 登录凭据格式无效，请执行 /login cursor");
	}
}

export async function cursorUsage(registry: Pick<ModelRegistry, "getProviderAuth">): Promise<UsageSourceView> {
	let credential = readStoredCredential("cursor");
	if (credential?.type === "oauth" && credential.expires <= Date.now() + 30_000) {
		try {
			await registry.getProviderAuth("cursor");
		} catch {
			throw new Error("Cursor OAuth 刷新失败，请执行 /login cursor");
		}
		credential = readStoredCredential("cursor");
	}
	if (credential?.type !== "oauth") {
		return { id: "cursor", label: "Cursor", metrics: [
			{ kind: "note", tone: "warning", text: "未登录" },
			{ kind: "note", tone: "dim", text: "执行 /login cursor 完成 OAuth 登录后重试" },
		] };
	}
	const cookie = sessionCookie(credential.access);
	let response: Response;
	try {
		response = await fetch(USAGE_URL, {
			headers: { Accept: "application/json", Cookie: cookie },
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
		});
	} catch {
		throw new Error("连接 Cursor 用量接口失败或超时，请检查网络后重试");
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`Cursor 用量查询失败（HTTP ${response.status}）${response.status === 401 ? "，请重试 /login cursor" : ""}`);
	}
	const data = await response.json().catch(() => { throw new Error("Cursor 用量接口未返回有效 JSON"); });
	const view = parseUsage(data);
	return cursorView(view);
}
