import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { plainText, type Metric, type UsageSourceView } from "../usage-panel/panel.ts";

export type ClaudeAccount = Readonly<{
	id: string;
	label: string;
	credentialSource: Readonly<{ kind: "native-file"; directory: string }>;
}>;
export type ClaudeWindowKey = "five_hour" | "seven_day" | "seven_day_opus" | "seven_day_sonnet" | "seven_day_oauth_apps";
export type ClaudeWindow = Readonly<{ key: ClaudeWindowKey; used?: number; reset?: Date }>;
export type ClaudeObservation =
	| { status: "ok"; observedAt: Date; windows: readonly [ClaudeWindow, ...ClaudeWindow[]] }
	| { status: "unavailable"; reason: "missing" | "unsupported" | "scope" | "no-windows" }
	| { status: "auth"; reason: "expired" }
	| { status: "auth"; reason: "denied"; http: 401 | 403 }
	| { status: "error"; cause: "http"; http: number }
	| { status: "error"; cause: "credential-read" | "credential-format" | "timeout" | "network" | "format" | "unexpected" };
export type ClaudeIdentity = { status: "unknown" } | { status: "verified"; representativeId: string };
export type ClaudeSnapshot = Readonly<{
	account: Pick<ClaudeAccount, "id" | "label">;
	observation: ClaudeObservation;
	identity: ClaudeIdentity;
}>;
export type ClaudeAccountsResult = { status: "ok"; accounts: readonly ClaudeAccount[] } | { status: "error"; cause: "config" };
export type ClaudeParseResult = Extract<ClaudeObservation, { status: "ok" }>
	| { status: "unavailable"; reason: "no-windows" } | { status: "error"; cause: "format" };
export type ClaudeCollectOptions = Readonly<{ timeoutMs?: number }>;

const WINDOWS: readonly (readonly [ClaudeWindowKey, string])[] = [
	["five_hour", "5 小时窗口"], ["seven_day", "7 天窗口"], ["seven_day_opus", "7 天 Opus"],
	["seven_day_sonnet", "7 天 Sonnet"], ["seven_day_oauth_apps", "7 天 OAuth 应用"],
];
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const keysOnly = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
const failure = (cause: Exclude<Extract<ClaudeObservation, { status: "error" }>["cause"], "http">): ClaudeObservation => ({ status: "error", cause });

export function readClaudeAccounts(env: NodeJS.ProcessEnv = process.env, userHome = homedir()): ClaudeAccountsResult {
	try {
		const expand = (path: string) => resolve(path.startsWith("~/") ? join(userHome, path.slice(2)) : path).normalize("NFC");
		if (env.CLAUDE_USAGE_ACCOUNTS === undefined) {
			const directory = env.CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined
				? env.CLAUDE_SECURESTORAGE_CONFIG_DIR || join(userHome, ".claude")
				: env.CLAUDE_CONFIG_DIR || join(userHome, ".claude");
			if (directory.includes("\0")) return { status: "error", cause: "config" };
			return { status: "ok", accounts: [{ id: "default", label: "默认", credentialSource: { kind: "native-file", directory: expand(directory) } }] };
		}
		const raw: unknown = JSON.parse(env.CLAUDE_USAGE_ACCOUNTS);
		if (!Array.isArray(raw) || raw.length > 8) return { status: "error", cause: "config" };
		const ids = new Set<string>();
		const labels = new Set<string>();
		const accounts: ClaudeAccount[] = [];
		for (const item of raw) {
			if (!record(item) || !keysOnly(item, ["id", "label", "credentialSource"]) || typeof item.id !== "string"
				|| !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(item.id) || ids.has(item.id) || typeof item.label !== "string") return { status: "error", cause: "config" };
			const label = item.label.trim();
			const source = item.credentialSource;
			if (!label || Array.from(label).length > 24 || plainText(label, 24) !== label || labels.has(label)
				|| !record(source) || !keysOnly(source, ["kind", "directory"]) || source.kind !== "native-file"
				|| typeof source.directory !== "string" || !source.directory || source.directory.includes("\0")
				|| !(isAbsolute(source.directory) || source.directory.startsWith("~/")) || /\$|`/.test(source.directory)) return { status: "error", cause: "config" };
			ids.add(item.id);
			labels.add(label);
			accounts.push({ id: item.id, label, credentialSource: { kind: "native-file", directory: expand(source.directory) } });
		}
		return { status: "ok", accounts };
	} catch {
		return { status: "error", cause: "config" };
	}
}

export function parseClaudeUsage(data: unknown, observedAt: Date): ClaudeParseResult {
	if (!record(data)) return { status: "error", cause: "format" };
	const windows: ClaudeWindow[] = [];
	for (const [key] of WINDOWS) {
		const bucket = data[key];
		if (bucket == null) continue;
		if (!record(bucket)) return { status: "error", cause: "format" };
		const used = typeof bucket.utilization === "number" && Number.isFinite(bucket.utilization) && bucket.utilization >= 0 ? bucket.utilization : undefined;
		const date = typeof bucket.resets_at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(bucket.resets_at) ? new Date(bucket.resets_at) : undefined;
		const reset = date && Number.isFinite(date.getTime()) ? date : undefined;
		if (used !== undefined || reset !== undefined) windows.push({ key, used, reset });
	}
	return windows.length ? { status: "ok", observedAt, windows: windows as [ClaudeWindow, ...ClaudeWindow[]] } : { status: "unavailable", reason: "no-windows" };
}

class ClaudeFailure extends Error {
	constructor(readonly observation: ClaudeObservation) { super("Claude usage unavailable"); }
}

function bounded<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const abort = () => reject(new ClaudeFailure(failure("timeout")));
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

async function credentialToken(account: ClaudeAccount, signal: AbortSignal): Promise<string> {
	const stream = createReadStream(join(account.credentialSource.directory, ".credentials.json"), {
		flags: constants.O_RDONLY | constants.O_NONBLOCK, highWaterMark: 64 * 1024, signal,
	});
	try {
		const bytes: Buffer[] = [];
		let size = 0;
		for await (const chunk of stream) {
			size += chunk.length;
			if (size > 1024 * 1024) throw new ClaudeFailure(failure("credential-format"));
			bytes.push(chunk);
		}
		let data: unknown;
		try { data = JSON.parse(Buffer.concat(bytes).toString("utf8")); }
		catch { throw new ClaudeFailure(failure("credential-format")); }
		if (!record(data)) throw new ClaudeFailure(failure("credential-format"));
		if (!("claudeAiOauth" in data)) throw new ClaudeFailure({ status: "unavailable", reason: "unsupported" });
		const oauth = data.claudeAiOauth;
		if (!record(oauth)) throw new ClaudeFailure(failure("credential-format"));
		if (oauth.accessToken === undefined || oauth.accessToken === "") throw new ClaudeFailure({ status: "unavailable", reason: "missing" });
		if (typeof oauth.accessToken !== "string" || !/^[\x21-\x7e]+$/.test(oauth.accessToken)
			|| typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt)
			|| !Array.isArray(oauth.scopes) || !oauth.scopes.every(scope => typeof scope === "string")) throw new ClaudeFailure(failure("credential-format"));
		if (oauth.expiresAt <= Date.now()) throw new ClaudeFailure({ status: "auth", reason: "expired" });
		if (!oauth.scopes.includes("user:profile")) throw new ClaudeFailure({ status: "unavailable", reason: "scope" });
		return oauth.accessToken;
	} catch (error) {
		if (signal.aborted) throw new ClaudeFailure(failure("timeout"));
		if (error instanceof ClaudeFailure) throw error;
		const code = (error as NodeJS.ErrnoException)?.code;
		throw new ClaudeFailure(code === "ENOENT" || code === "ENOTDIR" ? { status: "unavailable", reason: "missing" } : failure("credential-read"));
	} finally {
		stream.destroy();
	}
}

async function request(path: "usage" | "profile", token: string, signal: AbortSignal): Promise<unknown> {
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (signal.aborted) abort();
	else signal.addEventListener("abort", abort, { once: true });
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	try {
		let response: Response;
		try {
			response = await bounded(fetch(`https://api.anthropic.com/api/oauth/${path}`, {
				method: "GET", redirect: "error", signal: controller.signal,
				headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "anthropic-beta": "oauth-2025-04-20", "User-Agent": "pi-ai-usage/1" },
			}), signal);
		} catch (error) {
			if (error instanceof ClaudeFailure) throw error;
			throw new ClaudeFailure(failure("network"));
		}
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new ClaudeFailure(response.status === 401 || response.status === 403
				? { status: "auth", reason: "denied", http: response.status } : { status: "error", cause: "http", http: response.status });
		}
		reader = response.body?.getReader();
		if (!reader) throw new ClaudeFailure(failure("format"));
		const chunks: Uint8Array[] = [];
		let size = 0;
		for (;;) {
			const { done, value } = await bounded(reader.read(), signal);
			if (done) break;
			size += value.byteLength;
			if (size > 256 * 1024) throw new ClaudeFailure(failure("format"));
			chunks.push(value);
		}
		try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
		catch { throw new ClaudeFailure(failure("format")); }
	} catch (error) {
		if (signal.aborted) throw new ClaudeFailure(failure("timeout"));
		throw error instanceof ClaudeFailure ? error : new ClaudeFailure(failure("network"));
	} finally {
		controller.abort();
		signal.removeEventListener("abort", abort);
		if (reader) {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	}
}

async function inspect(account: ClaudeAccount, multiple: boolean, timeoutMs: number): Promise<{ observation: ClaudeObservation; identityHash?: string }> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const token = await bounded(credentialToken(account, controller.signal), controller.signal);
		const [usage, profile] = await Promise.allSettled([
			request("usage", token, controller.signal),
			multiple ? request("profile", token, controller.signal) : Promise.resolve(undefined),
		]);
		const observation = usage.status === "fulfilled" ? parseClaudeUsage(usage.value, new Date())
			: usage.reason instanceof ClaudeFailure ? usage.reason.observation : failure("unexpected");
		const uuid = profile.status === "fulfilled" && record(profile.value) && record(profile.value.account) ? profile.value.account.uuid : undefined;
		const identityHash = typeof uuid === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(uuid)
			? createHash("sha256").update(uuid.toLowerCase()).digest("hex") : undefined;
		return { observation, identityHash };
	} catch (error) {
		return { observation: error instanceof ClaudeFailure ? error.observation : failure("unexpected") };
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
}

export async function collectClaudeUsage(accounts: readonly ClaudeAccount[], { timeoutMs = 12_000 }: ClaudeCollectOptions = {}): Promise<ClaudeSnapshot[]> {
	const settled = await Promise.allSettled(accounts.map(account => inspect(account, accounts.length > 1, timeoutMs)));
	const representatives = new Map<string, string>();
	return settled.map((outcome, index) => {
		const { id, label } = accounts[index];
		const { observation, identityHash } = outcome.status === "fulfilled" ? outcome.value : { observation: failure("unexpected"), identityHash: undefined };
		if (identityHash && !representatives.has(identityHash)) representatives.set(identityHash, id);
		return { account: { id, label }, observation, identity: identityHash
			? { status: "verified", representativeId: representatives.get(identityHash)! } : { status: "unknown" } };
	});
}

const ERRORS = {
	"credential-read": "无法只读访问 Claude Code 凭据",
	"credential-format": "Claude Code 凭据格式无效",
	timeout: "Claude Code 查询超时，未取得完整结果",
	network: "无法连接 Claude Code 用量接口",
	format: "Claude Code 用量接口响应格式无效",
	unexpected: "Claude Code 用量查询失败",
} as const;

function observationMetrics(observation: ClaudeObservation): Metric[] {
	if (observation.status === "ok" || (observation.status === "unavailable" && observation.reason === "no-windows")) {
		const windows = observation.status === "ok" ? observation.windows : [];
		const metrics: Metric[] = WINDOWS.flatMap(([key, label], index) => {
			const window = windows.find(window => window.key === key);
			return index < 2 || window ? [{ kind: "quota", label, used: window?.used, reset: window?.reset }] : [];
		});
		if (observation.status === "ok") metrics.push(
			{ kind: "field", label: "观测时间", value: observation.observedAt.toISOString() },
			{ kind: "note", tone: "dim", text: "用量窗口相互重叠，不是 API 账单，也不能相加或合并为余额" },
		);
		else metrics.push({ kind: "note", tone: "warning", text: "接口未提供可用的 Claude Code 用量窗口" });
		return metrics;
	}
	let text: string;
	if (observation.status === "unavailable") text = {
		missing: "未登录：未找到可用的 Claude Code 访问凭据",
		unsupported: "不支持查询：该来源没有原生 Claude Code OAuth 凭据",
		scope: "Claude Code 凭据缺少 user:profile 权限，无法查询订阅用量",
	}[observation.reason];
	else if (observation.status === "auth") text = observation.reason === "expired"
		? "Claude Code 凭据已过期；不会自动刷新或更改登录态"
		: `Claude Code 无权限查询用量（HTTP ${observation.http}），不代表用量为 0`;
	else text = observation.cause === "http" ? `Claude Code 用量查询失败（HTTP ${observation.http}）${observation.http === 429 ? "，请稍后再试" : ""}` : ERRORS[observation.cause];
	return [{ kind: "note", tone: "error", text }];
}

export function claudeViews(snapshots: readonly ClaudeSnapshot[]): UsageSourceView[] {
	const names = new Map(snapshots.map(snapshot => [snapshot.account.id, snapshot.account.label]));
	return snapshots.map(({ account, observation, identity }) => ({
		id: `claude:${account.id}`, label: `Claude Code · ${account.label}`, detail: "Claude Code 订阅 · 服务端已用比例",
		metrics: [
			...observationMetrics(observation),
			...(identity.status === "verified" && identity.representativeId !== account.id
				? [{ kind: "note", tone: "warning", text: `与 ${names.get(identity.representativeId)} 为同一 Claude Code 账号，不能作为独立账号重复计算` }] satisfies Metric[] : []),
			...(snapshots.length > 1 && identity.status === "unknown"
				? [{ kind: "note", tone: "warning", text: "未能验证账号同一性，不能确认与其他来源为不同账号" }] satisfies Metric[] : []),
		],
	}));
}

export async function claudeUsages(): Promise<UsageSourceView[]> {
	try {
		const config = readClaudeAccounts();
		if (config.status === "error") return [{ id: "claude:config", label: "Claude Code", metrics: [{ kind: "note", tone: "error", text: "Claude Code 账号配置无效，请检查 CLAUDE_USAGE_ACCOUNTS" }] }];
		return claudeViews(await collectClaudeUsage(config.accounts));
	} catch {
		return [{ id: "claude:error", label: "Claude Code", metrics: [{ kind: "note", tone: "error", text: ERRORS.unexpected }] }];
	}
}
