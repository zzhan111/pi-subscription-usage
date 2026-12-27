import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { readStoredCredential, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { plainText, type Metric, type UsageSourceView } from "../usage-panel/panel.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const SETTINGS_URL = "https://chatgpt.com/settings/usage";
const APP_SERVER_ARGS = ["-s", "read-only", "-a", "on-request", "app-server"];
const APP_SERVER_TIMEOUT_MS = 15_000;
const MAX_LINE = 1 << 20;

export type Source =
	| { provider: string; label: string; kind: "codex" }
	| { provider: string; label: string; kind: "codexHome"; homeEnv: string; defaultHome: string };
export const SOURCES: readonly Source[] = [
	{ provider: "openai-codex", label: "ChatGPT Codex", kind: "codex" },
	{ provider: "openai", label: "ChatGPT 订阅", kind: "codexHome", homeEnv: "GPT_USAGE_OPENAI_CODEX_HOME", defaultHome: ".codex-openai" },
];

export type UsageWindow = { seconds?: number; used?: number; reset?: Date };

export type UsageResult =
	| { status: "ok"; plan?: string; windows: UsageWindow[]; limitReached: boolean }
	| { status: "unsupported"; reason: "api-key" | "codex-non-chatgpt" }
	| { status: "missing" }
	| { status: "unconfigured"; piOAuth: boolean }
	| { status: "signed-out" }
	| { status: "denied"; http: number }
	| {
		status: "error";
		cause: "refresh" | "account" | "network" | "http" | "format" | "unexpected"
			| "codex-missing" | "spawn" | "timeout" | "exited" | "rpc" | "protocol" | "cancelled";
		http?: number; exitCode?: number; code?: number; message?: string;
	};

export type UsageSnapshot = { source: Source; result: UsageResult; sameAsEarlier: string[]; maybeSameAsEarlier: string[]; home?: string };

export type AuthPort = Pick<ModelRegistry, "getProviderAuth" | "getProviderAuthStatus">;

export type CollectOptions = { timeoutMs?: number; signal?: AbortSignal };

type Observation = { result: UsageResult; oauth: boolean; accountHash?: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const hashAccount = (id: string) => createHash("sha256").update(id).digest("hex");
const failure = (cause: Extract<UsageResult, { status: "error" }>["cause"]): UsageResult => ({ status: "error", cause });

export function parseCodexUsage(data: unknown): Extract<UsageResult, { status: "ok" }> {
	if (!isRecord(data) || (data.rate_limit != null && !isRecord(data.rate_limit))) throw new Error("format");
	const limits = data.rate_limit ?? {};
	const windows = [limits.primary_window, limits.secondary_window].filter(isRecord).map(window => {
		const resetAt = finite(window.reset_at);
		const resetAfter = finite(window.reset_after_seconds);
		return {
			seconds: finite(window.limit_window_seconds) || undefined,
			used: finite(window.used_percent),
			reset: resetAt ? new Date(resetAt * 1000) : resetAfter !== undefined ? new Date(Date.now() + resetAfter * 1000) : undefined,
		};
	});
	return {
		status: "ok",
		plan: typeof data.plan_type === "string" ? plainText(data.plan_type) || undefined : undefined,
		windows,
		limitReached: limits.limit_reached === true,
	};
}

export function parseCodexAccount(data: unknown): { kind: "chatgpt" | "signed-out" | "other"; plan?: string } {
	if (!isRecord(data) || !("account" in data)) throw new Error("format");
	if (data.account === null) return { kind: "signed-out" };
	if (!isRecord(data.account) || typeof data.account.type !== "string") throw new Error("format");
	if (data.account.type !== "chatgpt") return { kind: "other" };
	return { kind: "chatgpt", plan: typeof data.account.planType === "string" ? plainText(data.account.planType) || undefined : undefined };
}

export function parseCodexRateLimits(data: unknown): { usage: Extract<UsageResult, { status: "ok" }>; accountId?: string } {
	if (!isRecord(data) || !isRecord(data.rateLimits)) throw new Error("format");
	const limits = data.rateLimits;
	const windows = [limits.primary, limits.secondary].filter(window => window != null).map((window): UsageWindow => {
		if (!isRecord(window)) throw new Error("format");
		const minutes = finite(window.windowDurationMins);
		const resetsAt = finite(window.resetsAt);
		return { seconds: minutes ? minutes * 60 : undefined, used: finite(window.usedPercent), reset: resetsAt ? new Date(resetsAt * 1000) : undefined };
	});
	return {
		usage: {
			status: "ok",
			plan: typeof limits.planType === "string" ? plainText(limits.planType) || undefined : undefined,
			windows,
			limitReached: typeof limits.rateLimitReachedType === "string",
		},
		accountId: typeof data.accountId === "string" && data.accountId ? data.accountId : undefined,
	};
}

const EMAIL = /[^\s@<>()"']+@[^\s@<>()"']+/g;
const IDENTIFIER = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b(?:acct|account|user|org)[-_][\w-]+/gi;

function rpcError(error: Record<string, unknown>): UsageResult {
	const text = typeof error.message === "string"
		? plainText(plainText(error.message, 400).replace(EMAIL, "<邮箱>").replace(IDENTIFIER, "<ID>"), 80)
		: "";
	return { status: "error", cause: "rpc", ...(Number.isInteger(error.code) ? { code: error.code as number } : {}), ...(text ? { message: text } : {}) };
}

class AppServerFailure extends Error {
	constructor(readonly result: UsageResult) { super("app-server"); }
}

const within = (promise: Promise<unknown>, ms: number) =>
	new Promise<boolean>(done => { const timer = setTimeout(() => done(false), ms); promise.then(() => { clearTimeout(timer); done(true); }); });

export async function queryCodexHome(home: string, { timeoutMs = APP_SERVER_TIMEOUT_MS, signal }: CollectOptions = {}): Promise<Observation> {
	if (signal?.aborted) return { oauth: false, result: failure("cancelled") };
	const child = spawn("codex", APP_SERVER_ARGS, { env: { ...process.env, CODEX_HOME: home }, stdio: ["pipe", "pipe", "ignore"], detached: true });
	let fail!: (result: UsageResult) => void;
	let fatal = false;
	const failed = new Promise<never>((_, reject) => { fail = result => { fatal = true; reject(new AppServerFailure(result)); }; });
	failed.catch(() => {});
	const closed = new Promise<void>(done => { child.once("close", () => done()); child.once("error", () => { if (child.pid === undefined) done(); }); });
	child.once("error", (error: NodeJS.ErrnoException) => fail(failure(error.code === "ENOENT" ? "codex-missing" : "spawn")));
	child.once("close", code => fail({ status: "error", cause: "exited", ...(code !== null ? { exitCode: code } : {}) }));
	child.stdin.on("error", () => {});
	const timer = setTimeout(() => fail(failure("timeout")), timeoutMs);
	const abort = () => fail(failure("cancelled"));
	signal?.addEventListener("abort", abort, { once: true });

	const waiters = new Map<number, (message: Record<string, unknown>) => void>();
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
			const line = buffer.slice(0, end);
			buffer = buffer.slice(end + 1);
			let message: unknown;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			if (isRecord(message) && typeof message.id === "number" && !("method" in message)) waiters.get(message.id)?.(message);
		}
		if (buffer.length > MAX_LINE) fail(failure("protocol"));
	});
	let nextId = 0;
	const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
	const request = (method: string, params: object) => {
		const id = ++nextId;
		const reply = new Promise<unknown>((done, reject) => waiters.set(id, message => {
			waiters.delete(id);
			if (isRecord(message.error)) reject(new AppServerFailure(rpcError(message.error)));
			else if ("result" in message) done(message.result);
			else reject(new AppServerFailure(failure("protocol")));
		}));
		send({ id, method, params });
		return Promise.race([reply, failed]);
	};

	try {
		await request("initialize", { clientInfo: { name: "pi-gpt-usage", version: "1" } });
		send({ method: "initialized", params: {} });
		// account/read 只用于提前识别未登录或非 ChatGPT 登录；真实 codex 可能对它报错而 rateLimits 正常，故只有进程级故障才中止。
		let account: ReturnType<typeof parseCodexAccount> | undefined;
		try {
			account = parseCodexAccount(await request("account/read", {}));
		} catch (error) {
			if (fatal) throw error;
		}
		if (account?.kind === "signed-out") return { oauth: false, result: { status: "signed-out" } };
		if (account?.kind === "other") return { oauth: false, result: { status: "unsupported", reason: "codex-non-chatgpt" } };
		const { usage, accountId } = parseCodexRateLimits(await request("account/rateLimits/read", {}));
		return { oauth: true, accountHash: accountId && hashAccount(accountId), result: { ...usage, plan: usage.plan ?? account?.plan } };
	} catch (error) {
		return { oauth: false, result: error instanceof AppServerFailure ? error.result : failure("protocol") };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		if (child.pid !== undefined) {
			const group = (sig: NodeJS.Signals) => { try { process.kill(-child.pid!, sig); } catch {} };
			child.stdin.end();
			if (!await within(closed, 500)) {
				group("SIGTERM");
				if (!await within(closed, 1_000)) {
					group("SIGKILL");
					await within(closed, 1_000);
				}
			}
		}
	}
}

export function codexHomeDir(source: Extract<Source, { kind: "codexHome" }>): string {
	const configured = process.env[source.homeEnv]?.trim();
	if (!configured) return join(homedir(), source.defaultHome);
	return configured === "~" || configured.startsWith("~/") ? join(homedir(), configured.slice(1)) : resolve(configured);
}

async function inspectCodexHome(source: Source, home: string, options: CollectOptions): Promise<Observation> {
	const loggedIn = await stat(join(home, "auth.json")).then(info => info.isFile(), () => false);
	if (!loggedIn) {
		const piOAuth = readStoredCredential(source.provider)?.type === "oauth";
		return { oauth: piOAuth, result: { status: "unconfigured", piOAuth } };
	}
	return queryCodexHome(home, options);
}

function chatgptAccountId(token: unknown): string | undefined {
	try {
		const claims = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString());
		const id = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
		return typeof id === "string" && id ? id : undefined;
	} catch {
		return undefined;
	}
}

async function queryCodex(token: string, accountId: string): Promise<UsageResult> {
	let response: Response;
	try {
		response = await fetch(USAGE_URL, {
			headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "chatgpt-account-id": accountId, originator: "pi" },
			redirect: "error",
			signal: AbortSignal.timeout(20_000),
		});
	} catch {
		return { status: "error", cause: "network" };
	}
	if (!response.ok) {
		await response.body?.cancel();
		return response.status === 401 || response.status === 403
			? { status: "denied", http: response.status }
			: { status: "error", cause: "http", http: response.status };
	}
	try {
		return parseCodexUsage(await response.json());
	} catch {
		return { status: "error", cause: "format" };
	}
}

async function inspect(auth: AuthPort, source: Source, home: string | undefined, options: CollectOptions): Promise<Observation> {
	if (home !== undefined) return inspectCodexHome(source, home, options);
	const stored = readStoredCredential(source.provider)?.type;
	if (stored !== "oauth") {
		const status = auth.getProviderAuthStatus(source.provider);
		// 快照里的 "stored" 可能已过期（其他进程已 logout），以 auth.json 为准。
		return stored === "api_key" || (status.configured && status.source !== "stored")
			? { oauth: false, result: { status: "unsupported", reason: "api-key" } }
			: { oauth: false, result: { status: "missing" } };
	}
	let resolved: Awaited<ReturnType<AuthPort["getProviderAuth"]>>;
	try {
		resolved = await auth.getProviderAuth(source.provider);
	} catch {
		return { oauth: true, result: { status: "error", cause: "refresh" } };
	}
	if (!resolved) return { oauth: false, result: { status: "missing" } };
	if (resolved.source !== "OAuth") return { oauth: false, result: { status: "unsupported", reason: "api-key" } };
	const accountId = chatgptAccountId(resolved.auth.apiKey);
	if (!accountId) return { oauth: true, result: { status: "error", cause: "account" } };
	return { oauth: true, accountHash: hashAccount(accountId), result: await queryCodex(String(resolved.auth.apiKey), accountId) };
}

export async function collectUsage(auth: AuthPort, sources: readonly Source[] = SOURCES, options: CollectOptions = {}): Promise<UsageSnapshot[]> {
	const homes = sources.map(source => source.kind === "codexHome" ? codexHomeDir(source) : undefined);
	const settled = await Promise.allSettled(sources.map((source, index) => inspect(auth, source, homes[index], options)));
	const observations = settled.map((outcome): Observation =>
		outcome.status === "fulfilled" ? outcome.value : { oauth: false, result: failure("unexpected") });
	return observations.map((observation, index) => {
		const earlier = observations.slice(0, index).flatMap((other, i) => observation.oauth && other.oauth ? [{ ...other, provider: sources[i].provider }] : []);
		return {
			source: sources[index],
			result: observation.result,
			sameAsEarlier: earlier.filter(other => observation.accountHash && other.accountHash === observation.accountHash).map(other => other.provider),
			maybeSameAsEarlier: earlier.filter(other => !observation.accountHash || !other.accountHash).map(other => other.provider),
			...(homes[index] !== undefined ? { home: homes[index] } : {}),
		};
	});
}

function windowLabel(seconds: number | undefined, index: number): string {
	if (seconds && seconds % 86_400 === 0) return `${seconds / 86_400} 天窗口`;
	if (seconds && seconds % 3_600 === 0) return `${seconds / 3_600} 小时窗口`;
	return index === 0 ? "主窗口" : "次窗口";
}

const ERRORS: Record<Extract<UsageResult, { status: "error" }>["cause"], string> = {
	refresh: "OAuth 刷新失败",
	account: "凭据缺少 ChatGPT 账号信息",
	network: "连接用量接口失败或超时",
	http: "用量查询失败",
	format: "用量接口响应格式已变化",
	unexpected: "用量查询失败",
	"codex-missing": "未找到 codex 命令（不在 PATH 中），无法查询",
	spawn: "无法启动 codex app-server",
	timeout: "codex app-server 响应超时，未取得用量",
	exited: "codex app-server 意外退出，未取得用量",
	rpc: "codex app-server 返回错误",
	protocol: "codex app-server 响应格式已变化",
	cancelled: "查询已取消",
};

function displayHome(home: string): string {
	const base = homedir();
	return plainText(home === base ? "~" : home.startsWith(`${base}/`) ? `~${home.slice(base.length)}` : home, 120);
}

function shellHome(home: string): string {
	const shown = displayHome(home);
	if (/^~?[\w./+@%:,=-]*$/.test(shown)) return shown;
	return `'${plainText(home, 120).replace(/'/g, "'\\''")}'`;
}

const sourceName = (snapshot: UsageSnapshot) =>
	snapshot.home !== undefined ? `Codex 登录（${displayHome(snapshot.home)}）` : snapshot.source.provider;

function errorText(result: Extract<UsageResult, { status: "error" }>): string {
	const detail = result.cause === "rpc" ? (result.message ? `：${result.message}` : result.code !== undefined ? `（${result.code}）` : "") : "";
	return ERRORS[result.cause] + (result.http ? `（HTTP ${result.http}）` : "")
		+ (result.exitCode !== undefined ? `（退出码 ${result.exitCode}）` : "") + detail;
}

function metrics({ source, result, home }: UsageSnapshot): Metric[] {
	const login: Metric = home !== undefined
		? { kind: "note", tone: "dim", text: `运行 CODEX_HOME=${shellHome(home)} codex login 登录后重试（不会自动打开登录）` }
		: { kind: "note", tone: "dim", text: `执行 /login ${source.provider} 后重试（不会自动打开登录）` };
	switch (result.status) {
		case "ok": {
			const quotas: Metric[] = result.windows.map((window, index) => ({ kind: "quota", label: windowLabel(window.seconds, index), used: window.used, reset: window.reset }));
			if (!quotas.length) quotas.push({ kind: "note", tone: "dim", text: "接口未返回用量窗口" });
			if (result.limitReached) quotas.push({ kind: "note", tone: "error", text: "已达到用量上限" });
			return quotas;
		}
		case "unsupported":
			return result.reason === "codex-non-chatgpt"
				? [{ kind: "note", tone: "warning", text: "不支持查询：该目录的 Codex 登录不是 ChatGPT 账号（如 API key），不含订阅用量" }]
				: [{ kind: "note", tone: "warning", text: "不支持查询：API key 不含订阅用量，也不是 Codex OAuth" }];
		case "missing":
			return [{ kind: "note", tone: "warning", text: "未登录" }, login];
		case "unconfigured":
			return [
				{ kind: "note", tone: "warning", text: "未登录：该目录下没有 Codex 登录（auth.json）" },
				...(result.piOAuth ? [
					{ kind: "note", tone: "dim", text: `Pi 已有 ${source.provider} 登录凭据（未验证有效性）` },
					{ kind: "note", tone: "warning", text: "Pi 的 ChatGPT 订阅登录不支持在此查询用量，请用 codex login 登录该账号" },
				] satisfies Metric[] : []),
				login,
				...(result.piOAuth ? [{ kind: "note", tone: "dim", text: `也可在 ${SETTINGS_URL} 查看` }] satisfies Metric[] : []),
			];
		case "signed-out":
			return [{ kind: "note", tone: "warning", text: "未登录：codex 报告该目录没有有效登录" }, login];
		case "denied":
			return [{ kind: "note", tone: "error", text: `无权限查询用量（HTTP ${result.http}），不代表用量为 0` }, login];
		case "error": {
			const hint: Metric[] = result.cause === "refresh" || result.cause === "account" || result.cause === "rpc" ? [login]
				: result.cause === "codex-missing" ? [{ kind: "note", tone: "dim", text: "安装 Codex CLI 并确保 codex 在 PATH 中后重试" }] : [];
			return [{ kind: "note", tone: "error", text: errorText(result) }, ...hint];
		}
	}
}

export function gptViews(snapshots: readonly UsageSnapshot[]): UsageSourceView[] {
	const names = new Map(snapshots.map(snapshot => [snapshot.source.provider, sourceName(snapshot)]));
	return snapshots.map((snapshot): UsageSourceView => {
		const { source, result, sameAsEarlier } = snapshot;
		const plan = result.status === "ok" && result.plan ? ` · ${result.plan}` : "";
		return {
			id: source.provider,
			label: source.label,
			detail: sourceName(snapshot) + plan,
			metrics: [
				...metrics(snapshot),
				...sameAsEarlier.map((other): Metric => ({ kind: "note", tone: "muted", text: `与 ${names.get(other) ?? other} 为同一 ChatGPT 账号，额度共享，勿重复计算` })),
			],
		};
	});
}

export async function gptUsages(registry: AuthPort): Promise<UsageSourceView[]> {
	return gptViews(await collectUsage(registry));
}
