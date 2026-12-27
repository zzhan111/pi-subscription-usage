import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, ModelRegistry, ModelRuntime, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { codexHomeDir, collectUsage, gptViews, gptUsages, parseCodexAccount, parseCodexRateLimits, parseCodexUsage, SOURCES, type AuthPort, type Source } from "../extensions/ai-usage/gpt.ts";
import { renderUsageScreen, type UsageSourceView } from "../extensions/usage-panel/panel.ts";

const screenData = (sources: UsageSourceView[]) => ({ sources, updated: new Date("2026-10-22T00:00:00Z"), history: {} });
const screenState = { graphs: false, focus: "main" as const, mainOffset: 0, sideOffset: 0 };

const renderSources = (sources: UsageSourceView[], theme: Theme, width: number) => renderUsageScreen(screenData(sources), screenState, theme, width, 200);

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const codexToken = (account: string, tag = "") => jwt({ tag, "https://api.openai.com/auth": { chatgpt_account_id: account } });

const FAKE_CODEX = `#!/bin/sh
printf '%s\\n' "$*" > "$CODEX_HOME/args"
echo $$ > "$CODEX_HOME/pid"
printf '\\033[31mSTDERR-SECRET \\342\\226\\210 garbage\\n' >&2
if [ -f "$CODEX_HOME/hang" ]; then
  sleep 600 &
  echo $! > "$CODEX_HOME/grandchild"
  wait
fi
while IFS= read -r line; do
  printf '%s\\n' "$line" >> "$CODEX_HOME/calls"
  case "$line" in
    *'"method":"initialize"'*) m=initialize ;;
    *'"method":"account/read"'*) m=account-read ;;
    *'"method":"account/rateLimits/read"'*) m=rate-limits ;;
    *) continue ;;
  esac
  [ -f "$CODEX_HOME/exit-at-$m" ] && exit 3
  id=\${line#*\\"id\\":}; id=\${id%%,*}
  echo 'codex log line that is not JSON'
  echo '{"method":"account/rateLimits/updated","params":{"rateLimits":{"primary":{"usedPercent":0}}}}'
  printf '{"id":%s,"method":"server/request","params":{"rateLimits":{"primary":{"usedPercent":0}}}}\\n' "$id"
  printf '{"id":%s,%s\\n' "$id" "$(cat "$CODEX_HOME/$m.json")"
done
`;

export default async function () {
	const dir = await mkdtemp(join(tmpdir(), "pi-gpt-usage-check-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousKey = process.env.OPENAI_API_KEY;
	const previousHome = process.env.GPT_USAGE_OPENAI_CODEX_HOME;
	const previousPath = process.env.PATH;
	const originalFetch = globalThis.fetch;
	const codexHome = join(dir, "codex-openai");
	const fakeBin = join(dir, "bin");
	const emptyBin = join(dir, "empty-bin");
	const fakePath = `${fakeBin}:/usr/bin:/bin`;
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.GPT_USAGE_OPENAI_CODEX_HOME = codexHome;
	process.env.PATH = fakePath;
	delete process.env.OPENAI_API_KEY;
	const hour = 3_600_000;
	const tokenA = codexToken("acct-SECRET-A");
	const tokenB = codexToken("acct-SECRET-B");
	const codex = (access: string, expires = Date.now() + hour) => ({ type: "oauth", access, refresh: "synthetic-refresh", expires, accountId: "stored-ignored" });
	const chatgpt = { type: "oauth", access: jwt({ sub: "x" }), refresh: "synthetic-chatgpt-refresh", expires: Date.now() + hour, clientId: "c", scopes: [] };
	const wham = (overrides: object = {}) => ({
		user_id: "user-SECRET", account_id: "acct-SECRET-A", email: "secret@example.invalid", plan_type: "plus",
		rate_limit: {
			allowed: true, limit_reached: false,
			primary_window: { used_percent: 42, limit_window_seconds: 18_000, reset_after_seconds: 7_200, reset_at: Math.floor((Date.now() + 2 * hour) / 1000) },
			secondary_window: { used_percent: 7.5, limit_window_seconds: 604_800, reset_after_seconds: 400_000, reset_at: Math.floor((Date.now() + 400_000_000) / 1000) },
		},
		credits: { has_credits: false, unlimited: false, balance: "0" },
		...overrides,
	});
	const requests: { url: string; token?: string; account?: string }[] = [];
	const routes = new Map<string, () => Response>();
	const save = (value: unknown) => writeFile(join(dir, "auth.json"), JSON.stringify(value), { mode: 0o600 });
	try {
		initTheme("dark", false);
		const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		const ansiTheme = {
			fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
			bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
			bg: (_color: string, text: string) => `\x1b[7m${text}\x1b[27m`,
		} as unknown as Theme;

		const parsed = parseCodexUsage(wham({ plan_type: "专业\x1b[31m\u202e\u200f\u200b\x1b]8;;https://x.invalid\x07版\x9b1m Pro\x07" }));
		assert.equal(parsed.plan, "专业版 Pro", "full ANSI/OSC sequences and bidi/zero-width characters are dropped, CJK kept");
		assert.equal(parseCodexUsage(wham({ plan_type: "\x1b[0m\u202e" })).plan, undefined);
		assert.deepEqual(parsed.windows.map(w => [w.seconds, w.used]), [[18_000, 42], [604_800, 7.5]]);
		assert.ok(Math.abs(parsed.windows[0].reset!.getTime() - (Date.now() + 2 * hour)) < 2_000);
		assert.ok(!JSON.stringify(parsed).includes("SECRET"), "personal fields are dropped at the boundary");
		const sparse = parseCodexUsage(wham({ rate_limit: { limit_reached: true, primary_window: { used_percent: -1, reset_after_seconds: 60 }, secondary_window: null } }));
		assert.equal(sparse.windows.length, 1); assert.equal(sparse.windows[0].used, undefined, "invalid percent is unknown, not 0");
		assert.ok(sparse.windows[0].reset!.getTime() > Date.now()); assert.equal(sparse.limitReached, true);
		for (const noLimits of [{ plan_type: "plus", rate_limit: null }, { plan_type: "plus" }, {}]) {
			const result = parseCodexUsage(noLimits);
			assert.deepEqual(result.windows, [], "missing rate_limit is the same as null");
			assert.match(renderSources(gptViews([{ source: SOURCES[0], result, sameAsEarlier: [], maybeSameAsEarlier: [] }]), plainTheme, 400).join("\n"), /接口未返回用量窗口/);
		}
		for (const bad of [null, [], "x", { rate_limit: "x" }, { rate_limit: [] }]) assert.throws(() => parseCodexUsage(bad), /format/);

		await mkdir(fakeBin);
		await mkdir(emptyBin);
		await writeFile(join(fakeBin, "codex"), FAKE_CODEX, { mode: 0o755 });

		const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		runtime.registerProvider("openai-codex-work", {
			api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [],
			oauth: {
				name: "Synthetic work Codex",
				async login() { throw new Error("login must never start"); },
				async refreshToken(credential) { return credential; },
				getApiKey(credential) { return credential.access; },
			},
		});
		const registry = new ModelRegistry(runtime);
		const reload = async (creds: unknown) => {
			await save(creds);
			await registry.refresh({ allowNetwork: false });
			requests.length = 0;
			routes.clear();
		};
		globalThis.fetch = (async (url, options) => {
			const href = String(url);
			if (href === USAGE_URL) {
				assert.equal(options?.redirect, "error", "never forward the token across redirects");
				assert.ok(options?.signal, "usage request has a timeout");
				const headers = new Headers(options?.headers);
				requests.push({ url: href, token: headers.get("Authorization")?.replace("Bearer ", ""), account: headers.get("chatgpt-account-id") ?? undefined });
				const route = routes.get(headers.get("chatgpt-account-id")!);
				assert.ok(route, `unexpected usage request for ${headers.get("chatgpt-account-id")}`);
				return route();
			}
			requests.push({ url: href });
			const route = routes.get(href);
			assert.ok(route, `unexpected request ${href}`);
			return route();
		}) as typeof fetch;
		const statuses = (snapshots: Awaited<ReturnType<typeof collectUsage>>) =>
			snapshots.map(s => `${s.source.provider}:${s.result.status}${"reason" in s.result ? `/${s.result.reason}` : ""}${"cause" in s.result ? `/${s.result.cause}` : ""}`);
		const homeLabel = `Codex 登录（${codexHome}）`;
		const flat = (text: string) => text.replace(/[\s│]+/g, "");

		assert.equal(SOURCES[1].kind, "codexHome");
		await reload({ "openai-codex": codex(tokenA), openai: chatgpt });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		let snapshots = await collectUsage(registry);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:unconfigured"]);
		assert.deepEqual(requests, [{ url: USAGE_URL, token: tokenA, account: "acct-SECRET-A" }], "account id comes from the token claim; ChatGPT OAuth is never queried");
		assert.equal(existsSync(codexHome), false, "an absent Codex home is never created and codex is not started");
		assert.deepEqual(snapshots[1].maybeSameAsEarlier, ["openai-codex"]); assert.deepEqual(snapshots[0].maybeSameAsEarlier, []);
		const full = renderSources(gptViews(snapshots), plainTheme, 400).join("\n");
		for (const text of ["AI 用量", "openai-codex · plus", "5 小时窗口", "42.0%", "7 天窗口",
			"Codex 登录（", "未登录：该目录下没有 Codex 登录（auth.json）", "Pi 已有 openai 登录凭据（未验证有效性）",
			"Pi 的 ChatGPT 订阅登录不支持在此查询用量", "codex login", "https://chatgpt.com/settings/usage", "[Esc] 关闭"]) {
			assert.ok(flat(full).includes(flat(text)), `panel shows ${text}\n${full}`);
		}
		assert.ok(flat(full).includes(flat(homeLabel)) && flat(full).includes(flat(`运行 CODEX_HOME=${codexHome} codex login 登录后重试`)), full);
		assert.ok(!flat(full).includes(flat("ChatGPT 订阅 · openai")), "the Codex-home row never claims to be Pi's openai login");
		assert.ok(gptViews(snapshots).every(source => source.metrics.every(metric => metric.kind !== "stat")), "subscription usage must not invent balances");
		for (const secret of ["SECRET", "secret@", tokenA, "synthetic"]) assert.ok(!full.includes(secret), `panel must not show ${secret}`);
		for (const speculative of ["可能与", "本地无法确认", "没有只读用量接口"]) assert.ok(!full.includes(speculative), `panel must not show ${speculative}\n${full}`);

		for (const w of [100, 76, 60, 40, 24, 12, 8, 4, 1]) {
			const lines = renderSources(gptViews(snapshots), ansiTheme, w);
			for (const line of lines) assert.ok(visibleWidth(line) <= w, `width ${w}: ${JSON.stringify(line)}`);
			if (w >= 20) assert.equal(new Set(lines.map(visibleWidth)).size, 1, `screen lines must align at width ${w}`);
		}

		await reload({});
		const staleRegistry = new ModelRegistry(await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false }));
		await save({ "openai-codex": codex(tokenA), openai: chatgpt });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		assert.deepEqual(statuses(await collectUsage(staleRegistry)), ["openai-codex:ok", "openai:unconfigured"], "a stored login counts even before the registry snapshot refreshes");

		const expiredChatgpt = { ...chatgpt, expires: Date.now() - 1_000 };
		await reload({ openai: expiredChatgpt });
		assert.deepEqual(statuses(await collectUsage(registry)), ["openai-codex:missing", "openai:unconfigured"]);
		assert.deepEqual(requests, [], "expired ChatGPT subscription OAuth is neither refreshed nor queried");
		assert.deepEqual(JSON.parse(await readFile(join(dir, "auth.json"), "utf8")).openai, expiredChatgpt);

		await reload({ "openai-codex": codex(tokenA), openai: chatgpt });
		await save({ openai: chatgpt });
		assert.deepEqual(statuses(await collectUsage(registry)), ["openai-codex:missing", "openai:unconfigured"], "a logout by another process is missing, not an API key");
		assert.equal(requests.length, 0);

		await reload({});
		snapshots = await collectUsage(registry);
		assert.deepEqual(statuses(snapshots), ["openai-codex:missing", "openai:unconfigured"]);
		assert.equal(requests.length, 0, "missing credentials never trigger network or login");
		let text = renderSources(gptViews(snapshots), plainTheme, 400).join("\n");
		assert.match(flat(text), /执行\/loginopenai-codex后重试（不会自动打开登录）.*未登录：该目录下没有Codex登录.*CODEX_HOME=.+codexlogin/);
		assert.ok(!text.includes("Pi 已有"), "no Pi-credential hint without a Pi openai login");

		await reload({ "openai-codex": { type: "api_key", key: "sk-SECRET-api-key" }, openai: { type: "api_key", key: "sk-SECRET-api-key" } });
		snapshots = await collectUsage(registry);
		assert.deepEqual(statuses(snapshots), ["openai-codex:unsupported/api-key", "openai:unconfigured"]);
		assert.deepEqual(snapshots[1].maybeSameAsEarlier, [], "an API key is not a ChatGPT account");
		text = renderSources(gptViews(snapshots), plainTheme, 400).join("\n");
		assert.match(text, /API key 不含订阅用量，也不是 Codex OAuth/); assert.ok(!text.includes("Pi 已有") && !text.includes("sk-SECRET"), text);

		process.env.OPENAI_API_KEY = "sk-SECRET-env-key";
		await reload({});
		snapshots = await collectUsage(registry);
		assert.deepEqual(statuses(snapshots), ["openai-codex:missing", "openai:unconfigured"]);
		delete process.env.OPENAI_API_KEY;
		assert.equal(requests.length, 0);

		for (const [status, expected] of [[401, "openai-codex:denied"], [403, "openai-codex:denied"], [429, "openai-codex:error/http"], [500, "openai-codex:error/http"]] as const) {
			await reload({ "openai-codex": codex(tokenA) });
			routes.set("acct-SECRET-A", () => new Response("upstream body with sk-SECRET", { status }));
			snapshots = await collectUsage(registry);
			assert.equal(statuses(snapshots)[0], expected);
			const text = renderSources(gptViews(snapshots), plainTheme, 400).join("\n");
			assert.ok(text.includes(`HTTP ${status}`) && !text.includes("SECRET") && !/\b0\.0%/.test(text), text);
			if (status < 404) assert.match(text, /不代表用量为 0[\s\S]*\/login openai-codex/);
		}

		await reload({ "openai-codex": codex(tokenA) });
		routes.set("acct-SECRET-A", () => { throw new Error(tokenA); });
		snapshots = await collectUsage(registry);
		assert.equal(statuses(snapshots)[0], "openai-codex:error/network");
		assert.ok(!JSON.stringify(snapshots).includes(tokenA));
		routes.set("acct-SECRET-A", () => new Response("not json"));
		assert.equal(statuses(await collectUsage(registry))[0], "openai-codex:error/format");

		await reload({ "openai-codex": codex(jwt({ sub: "no-account" })) });
		assert.equal(statuses(await collectUsage(registry))[0], "openai-codex:error/account");
		assert.equal(requests.length, 0);

		const refreshed = codexToken("acct-SECRET-A", "refreshed");
		await reload({ "openai-codex": codex(tokenA, Date.now() - 1_000) });
		routes.set(TOKEN_URL, () => Response.json({ access_token: refreshed, refresh_token: "synthetic-refresh-2", expires_in: 3600 }));
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		snapshots = await collectUsage(registry);
		assert.deepEqual(requests.map(r => r.url), [TOKEN_URL, USAGE_URL], "expired OAuth refreshes through Pi before querying");
		assert.equal(requests[1].token, refreshed);
		assert.equal(JSON.parse(await readFile(join(dir, "auth.json"), "utf8"))["openai-codex"].access, refreshed, "Pi persisted the refreshed credential");

		await reload({ "openai-codex": codex(tokenA, Date.now() - 1_000) });
		routes.set(TOKEN_URL, () => new Response("invalid_grant sk-SECRET", { status: 400 }));
		snapshots = await collectUsage(registry);
		assert.equal(statuses(snapshots)[0], "openai-codex:error/refresh");
		assert.deepEqual(requests.map(r => r.url), [TOKEN_URL], "no usage request after a failed refresh");
		assert.match(renderSources(gptViews(snapshots), plainTheme, 400).join("\n"), /OAuth 刷新失败[\s\S]*\/login openai-codex/);

		const sources: Source[] = [SOURCES[0], { provider: "openai-codex-work", label: "工作 Codex", kind: "codex" }, SOURCES[1]];
		await reload({ "openai-codex": codex(tokenA), "openai-codex-work": codex(tokenB), openai: chatgpt });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		routes.set("acct-SECRET-B", () => new Response(null, { status: 503 }));
		snapshots = await collectUsage(registry, sources);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai-codex-work:error/http", "openai:unconfigured"]);
		assert.deepEqual(snapshots[1].sameAsEarlier, [], "different account ids are different accounts");
		assert.deepEqual(snapshots[1].maybeSameAsEarlier, []);
		assert.deepEqual(snapshots[2].maybeSameAsEarlier, ["openai-codex", "openai-codex-work"]);
		const partial = renderSources(gptViews(snapshots), plainTheme, 400).join("\n");
		for (const item of ["42.0%", "工作 Codex", "openai-codex-work", "用量查询失败（HTTP 503）", "ChatGPT 订阅"]) {
			assert.ok(partial.includes(item), `one failed account does not hide ${item}`);
		}
		assert.ok(!partial.includes("可能与"), "unconfirmed identity is tracked but not shown");

		await reload({ "openai-codex": codex(tokenA), "openai-codex-work": codex(codexToken("acct-SECRET-A", "work")) });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		snapshots = await collectUsage(registry, sources);
		assert.deepEqual(snapshots[1].sameAsEarlier, ["openai-codex"]);
		assert.match(renderSources(gptViews(snapshots), plainTheme, 400).join("\n"), /与 openai-codex 为同一 ChatGPT 账号，额度共享，勿重复计算/);

		const now = Math.floor(Date.now() / 1000);
		const respond = (value: object) => JSON.stringify(value).slice(1);
		const chatgptAccount = { result: { account: { type: "chatgpt", email: "secret@example.invalid", planType: "plus" }, requiresOpenaiAuth: false } };
		const rateLimits = (overrides: object = {}, accountId: string | null = "acct-SECRET-C") => ({
			result: {
				rateLimits: {
					limitId: "codex", limitName: null, planType: "pro\x1b[31m\u202e\u200b", credits: null, rateLimitReachedType: null,
					primary: { usedPercent: 12.5, windowDurationMins: 300, resetsAt: now + 3 * 3600 },
					secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: now + 5 * 86400 },
					...overrides,
				},
				accountId, ordinaryUsageAllowed: true, rateLimitsByLimitId: null,
			},
		});
		type Scenario = { initialize?: object; account?: object; limits?: object; hang?: boolean; exitAt?: string; auth?: boolean };
		const scenario = async ({ initialize = { result: { userAgent: "fake", codexHome: codexHome, platformFamily: "unix", platformOs: "linux" } },
			account = chatgptAccount, limits = rateLimits(), hang = false, exitAt, auth = true }: Scenario = {}) => {
			await rm(codexHome, { recursive: true, force: true });
			await mkdir(codexHome);
			if (auth) await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
			await writeFile(join(codexHome, "initialize.json"), respond(initialize));
			await writeFile(join(codexHome, "account-read.json"), respond(account));
			await writeFile(join(codexHome, "rate-limits.json"), respond(limits));
			if (hang) await writeFile(join(codexHome, "hang"), "");
			if (exitAt) await writeFile(join(codexHome, `exit-at-${exitAt}`), "");
		};
		const fakeFile = (name: string) => readFile(join(codexHome, name), "utf8").then(value => value.trim(), () => undefined);
		const methods = async () => ((await fakeFile("calls")) ?? "").split("\n").filter(Boolean).map(line => JSON.parse(line).method);
		const exited = async (name: string) => {
			const pid = Number(await fakeFile(name));
			assert.ok(pid > 0, `fake codex wrote ${name}`);
			for (let i = 0; i < 100; i++) {
				try { process.kill(pid, 0); } catch { return; }
				await new Promise(done => setTimeout(done, 20));
			}
			assert.fail(`${name} process ${pid} is still running`);
		};
		const renderSubscription = () => renderSources(gptViews(snapshots).filter(source => source.id === "openai"), plainTheme, 400).join("\n");
		const render = (width = 400) => renderSources(gptViews(snapshots), plainTheme, width).join("\n");
		const quick = { timeoutMs: 400 };
		const neverShown = ["SECRET", "secret@", "STDERR", "garbage", "\x1b", "\u202e", "\u200b", tokenA];

		assert.equal(codexHomeDir(SOURCES[1] as Extract<Source, { kind: "codexHome" }>), codexHome, "GPT_USAGE_OPENAI_CODEX_HOME overrides the directory");
		delete process.env.GPT_USAGE_OPENAI_CODEX_HOME;
		assert.equal(codexHomeDir(SOURCES[1] as Extract<Source, { kind: "codexHome" }>), join(homedir(), ".codex-openai"), "default directory");
		process.env.GPT_USAGE_OPENAI_CODEX_HOME = "~/codex-x";
		assert.equal(codexHomeDir(SOURCES[1] as Extract<Source, { kind: "codexHome" }>), join(homedir(), "codex-x"), "leading ~ expands");
		process.env.GPT_USAGE_OPENAI_CODEX_HOME = codexHome;

		const account = parseCodexAccount(chatgptAccount.result);
		assert.deepEqual(account, { kind: "chatgpt", plan: "plus" }, "email is dropped at the boundary");
		assert.deepEqual(parseCodexAccount({ account: null, requiresOpenaiAuth: true }), { kind: "signed-out" });
		assert.deepEqual(parseCodexAccount({ account: { type: "apiKey" } }), { kind: "other" });
		for (const bad of [null, [], {}, { account: "x" }, { account: {} }]) assert.throws(() => parseCodexAccount(bad), /format/);
		const limitsParsed = parseCodexRateLimits(rateLimits().result);
		assert.deepEqual(limitsParsed.usage.windows.map(w => [w.seconds, w.used]), [[18_000, 12.5], [604_800, 60]]);
		assert.equal(limitsParsed.usage.windows[0].reset!.getTime(), (now + 3 * 3600) * 1000, "resetsAt is epoch seconds");
		assert.equal(limitsParsed.usage.plan, "pro"); assert.equal(limitsParsed.usage.limitReached, false); assert.equal(limitsParsed.accountId, "acct-SECRET-C");
		const sparseLimits = parseCodexRateLimits(rateLimits({ primary: { windowDurationMins: null, resetsAt: null }, secondary: null, planType: null, rateLimitReachedType: "rate_limit_reached" }, null).result);
		assert.deepEqual(sparseLimits.usage.windows, [{ seconds: undefined, used: undefined, reset: undefined }], "missing usedPercent is unknown, never 0");
		assert.equal(sparseLimits.usage.limitReached, true); assert.equal(sparseLimits.usage.plan, undefined); assert.equal(sparseLimits.accountId, undefined);
		for (const bad of [null, {}, { rateLimits: "x" }, { rateLimits: [] }, rateLimits({ primary: 5 }).result, rateLimits({ secondary: "x" }).result]) {
			assert.throws(() => parseCodexRateLimits(bad), /format/);
		}

		await reload({ "openai-codex": codex(tokenA), openai: chatgpt });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		await scenario();
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:ok"], "both accounts are shown together");
		assert.equal(await fakeFile("args"), "-s read-only -a on-request app-server");
		assert.deepEqual(await methods(), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
		assert.equal(JSON.parse((await fakeFile("calls"))!.split("\n")[0]).params.clientInfo.name, "pi-gpt-usage");
		await exited("pid");
		assert.deepEqual(snapshots[1].sameAsEarlier, [], "different account ids are different accounts");
		assert.deepEqual(snapshots[1].maybeSameAsEarlier, [], "both account ids known");
		assert.ok(!JSON.stringify(snapshots).includes("acct-SECRET"), "account ids never leave the parser unhashed");
		text = render();
		for (const item of [`${homeLabel} · pro`, "12.5%", "60.0%", ...(snapshots[1].result.status === "ok" ? snapshots[1].result.windows.map(window => window.reset!.toLocaleString("zh-CN", { hour12: false })) : [])]) {
			assert.ok(flat(renderSubscription()).includes(flat(item)), `codex home section shows ${item}\n${text}`);
		}
		assert.match(renderSubscription(), /5 小时窗口[\s\S]*7 天窗口/);
		for (const secret of neverShown) assert.ok(!text.includes(secret), `panel must not show ${JSON.stringify(secret)}`);
		assert.ok(!/(^|[^\d.])0\.0%/.test(renderSubscription()) && !text.includes("同一"), "notifications are not responses; no identity claim");
		for (const w of [100, 76, 60, 40, 24, 12, 8, 4, 1]) {
			const lines = renderSources(gptViews(snapshots), ansiTheme, w);
			for (const line of lines) assert.ok(visibleWidth(line) <= w, `width ${w}: ${JSON.stringify(line)}`);
		}

		await scenario({ limits: rateLimits({}, "acct-SECRET-A") });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(snapshots[1].sameAsEarlier, ["openai-codex"]);
		assert.match(render(), /与 openai-codex 为同一 ChatGPT 账号，额度共享，勿重复计算/);
		assert.ok(!render().includes("acct-SECRET"));
		snapshots = await collectUsage(registry, [SOURCES[1], SOURCES[0]], quick);
		assert.deepEqual(snapshots[1].sameAsEarlier, ["openai"]);
		assert.ok(flat(render()).includes(flat(`与 ${homeLabel} 为同一 ChatGPT 账号`)), "the shared-quota note names the Codex login, not Pi's openai");
		await scenario({ limits: rateLimits({}, null) });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(snapshots[1].sameAsEarlier, []); assert.deepEqual(snapshots[1].maybeSameAsEarlier, ["openai-codex"]);
		assert.ok(!render().includes("同一"), "unknown identity is never shown as the same account");

		await scenario({ auth: false });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:unconfigured"], "a directory without auth.json is not logged in");
		assert.equal(await fakeFile("pid"), undefined, "codex is not started without auth.json");

		process.env.PATH = emptyBin;
		await scenario();
		snapshots = await collectUsage(registry, SOURCES, quick);
		process.env.PATH = fakePath;
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:error/codex-missing"]);
		assert.match(renderSubscription(), /未找到 codex 命令（不在 PATH 中），无法查询[\s\S]*安装 Codex CLI/);

		await scenario({ hang: true });
		let started = Date.now();
		snapshots = await collectUsage(registry, SOURCES, { timeoutMs: 300 });
		assert.ok(Date.now() - started < 4_000, `timeout is bounded (${Date.now() - started} ms)`);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:error/timeout"], "a hung app-server does not affect the other account");
		await exited("pid"); await exited("grandchild");
		text = renderSubscription();
		assert.ok(text.includes("codex app-server 响应超时，未取得用量") && !text.includes("%"), text);

		await scenario({ hang: true });
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		started = Date.now();
		snapshots = await collectUsage(registry, SOURCES, { timeoutMs: 10_000, signal: controller.signal });
		assert.ok(Date.now() - started < 4_000, "cancel does not wait for the timeout");
		assert.equal(statuses(snapshots)[1], "openai:error/cancelled");
		await exited("pid"); await exited("grandchild");

		await scenario({ limits: { error: { code: -32600, message: "\x1b[31mtoken expired for secret@example.invalid acct-SECRET-C 0f1e2d3c-1111-2222-3333-444455556666\u202e" } } });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:error/rpc"]);
		text = render();
		assert.match(flat(renderSubscription()), /codexapp-server返回错误：tokenexpiredfor<邮箱><ID><ID>.*codexlogin/);
		for (const secret of [...neverShown, "0f1e2d3c"]) assert.ok(!text.includes(secret), `rpc error must not show ${JSON.stringify(secret)}`);
		await scenario({ initialize: { error: { code: -32603 } } });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.equal(statuses(snapshots)[1], "openai:error/rpc");
		assert.match(renderSubscription(), /codex app-server 返回错误（-32603）/);
		assert.deepEqual(await methods(), ["initialize"], "nothing is read after a failed handshake");

		for (const tolerated of [{ account: { error: { code: -32600, message: "account read failed for secret@example.invalid" } } }, { account: { result: {} } },
			{ account: { result: { account: { email: "secret@example.invalid" } } } }, { account: { bogus: true } }] satisfies Scenario[]) {
			await scenario(tolerated);
			snapshots = await collectUsage(registry, SOURCES, quick);
			assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:ok"], `account/read failure is not fatal: ${JSON.stringify(tolerated)}`);
			assert.deepEqual(await methods(), ["initialize", "initialized", "account/read", "account/rateLimits/read"]);
			assert.deepEqual(snapshots[1].sameAsEarlier, [], "different rateLimits account ids stay separate rows");
			text = render();
			assert.ok(flat(renderSubscription()).includes(flat(`${homeLabel} · pro`)) && renderSubscription().includes("12.5%"), text);
			assert.ok(!text.includes("secret@") && !text.includes("同一") && !text.includes("返回错误"), text);
		}
		await scenario({ account: { error: { code: -32600, message: "x" } }, limits: rateLimits({}, "acct-SECRET-A") });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(snapshots[1].sameAsEarlier, ["openai-codex"], "the same-account check needs only the rateLimits accountId");

		for (const bad of [{ limits: { result: { rateLimits: "x" } } }, { limits: rateLimits({ primary: 5 }) }, { limits: { bogus: true } }] satisfies Scenario[]) {
			await scenario(bad);
			snapshots = await collectUsage(registry, SOURCES, quick);
			assert.deepEqual(statuses(snapshots), ["openai-codex:ok", "openai:error/protocol"], JSON.stringify(bad));
			text = renderSubscription();
			assert.ok(text.includes("codex app-server 响应格式已变化") && !text.includes("%") && !text.includes("secret@"), text);
		}

		await scenario({ exitAt: "rate-limits" });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.equal(statuses(snapshots)[1], "openai:error/exited");
		assert.match(renderSubscription(), /codex app-server 意外退出，未取得用量（退出码 3）/);

		await scenario({ account: { result: { account: null, requiresOpenaiAuth: true } } });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.equal(statuses(snapshots)[1], "openai:signed-out");
		assert.deepEqual(await methods(), ["initialize", "initialized", "account/read"], "rate limits are not read when signed out");
		assert.match(flat(renderSubscription()), /未登录：codex报告该目录没有有效登录.*CODEX_HOME=.+codexlogin/);
		await scenario({ account: { result: { account: { type: "apiKey" }, requiresOpenaiAuth: true } } });
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.equal(statuses(snapshots)[1], "openai:unsupported/codex-non-chatgpt");

		await scenario();
		routes.set("acct-SECRET-A", () => new Response(null, { status: 503 }));
		snapshots = await collectUsage(registry, SOURCES, quick);
		assert.deepEqual(statuses(snapshots), ["openai-codex:error/http", "openai:ok"], "a failed Codex OAuth query does not hide the Codex login");
		const throwing: AuthPort = {
			getProviderAuthStatus() { throw new Error("auth store exploded sk-SECRET"); },
			async getProviderAuth() { throw new Error("auth store exploded sk-SECRET"); },
		};
		await reload({ openai: chatgpt });
		snapshots = await collectUsage(throwing, SOURCES, quick);
		assert.deepEqual(statuses(snapshots), ["openai-codex:error/unexpected", "openai:ok"], "one source throwing does not reject the others");
		assert.ok(!render().includes("sk-SECRET"));

		await reload({ "openai-codex": codex(tokenA), openai: chatgpt });
		routes.set("acct-SECRET-A", () => Response.json(wham()));
		await scenario();
		const sections = await gptUsages(registry);
		assert.deepEqual(sections.map(section => section.label), ["ChatGPT Codex", "ChatGPT 订阅"]);
		const built = renderSources(sections, plainTheme, 80).join("\n");
		assert.match(built, /42\.0%/);
		assert.match(built, /12\.5%/);

		console.error("PASS: GPT usage (Codex wham usage, missing rate_limit, sanitized plan, API-key unsupported, expired ChatGPT OAuth untouched, missing without login, 401/403 not zero, Pi refresh, partial failure, account identity, privacy, width-safe screen; "
			+ "Codex home via fake app-server: ok, same account, account/read failure tolerated, unconfigured, codex missing, timeout, cancel, RPC error, format change, exit, signed out, independence, process cleanup)");
	} catch (error) {
		console.error(error);
		throw error;
	} finally {
		globalThis.fetch = originalFetch;
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previousKey;
		if (previousHome === undefined) delete process.env.GPT_USAGE_OPENAI_CODEX_HOME;
		else process.env.GPT_USAGE_OPENAI_CODEX_HOME = previousHome;
		process.env.PATH = previousPath;
		await rm(dir, { recursive: true, force: true });
	}
}
