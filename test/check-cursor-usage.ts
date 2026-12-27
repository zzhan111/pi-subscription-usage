import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, ModelRegistry, ModelRuntime, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { cursorView, cursorUsage, formatUsage, parseUsage, sessionCookie, type UsageView } from "../extensions/ai-usage/cursor.ts";
import { renderUsageScreen, UsageScreen, type UsageSourceView } from "../extensions/usage-panel/panel.ts";

const screenData = (sources: UsageSourceView[]) => ({ sources, updated: new Date("2026-10-22T00:00:00Z"), history: {} });
const screenState = { graphs: false, focus: "main" as const, mainOffset: 0, sideOffset: 0 };

const renderUsage = (view: UsageView, theme: Theme, width: number) => renderUsageScreen(screenData([cursorView(view)]), screenState, theme, width, 60);

export default async function () {
	const dir = await mkdtemp(join(tmpdir(), "pi-cursor-usage-check-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const originalFetch = globalThis.fetch;
	process.env.PI_CODING_AGENT_DIR = dir;
	const token = `test.${Buffer.from(JSON.stringify({ sub: "google-oauth2|user_TEST123" })).toString("base64url")}.synthetic`;
	const credential = { type: "oauth", access: token, refresh: "synthetic-refresh", expires: Date.now() + 3_600_000 };
	const summary = {
		membershipType: "pro",
		billingCycleEnd: "2026-11-13T05:13:49.000Z",
		individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 78.9333 }, onDemand: { enabled: false } },
	};
	const requests: { url: string; cookie: string }[] = [];
	let replies: (() => Response)[] = [];
	const save = (value: unknown) => writeFile(join(dir, "auth.json"), JSON.stringify(value), { mode: 0o600 });
	try {
		initTheme("dark", false);
		const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		const ansiTheme = {
			fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
			bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
			bg: (_color: string, text: string) => `\x1b[7m${text}\x1b[27m`,
		} as unknown as Theme;
		const view = parseUsage(summary);
		for (const w of [100, 76, 60, 40, 24, 12, 8, 4, 1]) {
			const lines = renderUsage(view, ansiTheme, w);
			assert.ok(lines.length > 0, `width ${w} renders`);
			for (const line of lines) assert.ok(visibleWidth(line) <= w, `width ${w}: ${JSON.stringify(line)}`);
			if (w >= 20) assert.equal(new Set(lines.map(visibleWidth)).size, 1, `screen lines must align at width ${w}`);
		}
		assert.deepEqual(renderUsage(view, ansiTheme, 0), []);
		assert.ok(renderUsage(view, plainTheme, 100).every(line => visibleWidth(line) === 100), "screen uses the terminal width");
		const bar = (used?: number) => renderUsage({ ...view, quotas: [{ label: "x", used }] }, plainTheme, 60).join("\n");
		assert.ok(!bar(0).includes("█")); assert.ok(bar(0.4).includes("█"));
		assert.ok(bar(99.9).includes("░")); assert.ok(!bar(100).includes("░")); assert.ok(!bar(250).includes("░"));
		assert.ok(!bar(undefined).includes("█") && bar(undefined).includes("未提供"));
		assert.equal(parseUsage({ ...summary, membershipType: "专业版\x1b[1;31m\u202e\u2066\u200b\x1b]0;title\x07 Pro\x9b0m\x07" }).membership, "专业版 Pro");
		const bare = renderUsage(parseUsage({ ...summary, membershipType: "\x1b[0m\u202e" }), plainTheme, 76).join("\n");
		assert.ok(bare.includes("AI 用量") && !bare.includes("\u202e"), bare);
		for (const ms of [20 * 86_400_000, 5 * 3_600_000, 30 * 60_000, -60_000]) {
			const reset = new Date(Date.now() + ms);
			assert.ok(renderUsage({ ...view, reset }, plainTheme, 76).join("\n").includes(reset.toLocaleString("zh-CN", { hour12: false })));
		}
		const tag = { value: "A" };
		const tagTheme = { fg: (_color: string, text: string) => `<${tag.value}>${text}`, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		let closed = 0;
		const panel = new UsageScreen(screenData([cursorView(view)]), tagTheme, () => closed++, { terminal: { rows: 60 }, requestRender() {} });
		assert.deepEqual(panel.render(40), panel.render(40));
		tag.value = "B"; panel.invalidate();
		assert.match(panel.render(40).join(""), /<B>/); assert.ok(!panel.render(40).join("").includes("<A>"));
		for (const key of ["x", "\x1b[A"]) panel.handleInput(key);
		assert.equal(closed, 0, "unrelated keys must not close the panel");
		for (const key of ["\x1b", "\r", "q"]) panel.handleInput(key);
		assert.equal(closed, 3, "Esc, Enter and q close the panel");
		assert.match(formatUsage(summary), /已用 78\.9%，剩余 21\.1%/);
		assert.match(formatUsage(summary), /自有模型：已用 0\.0%，剩余 100\.0%/);
		assert.match(formatUsage({ individualUsage: { plan: { apiPercentUsed: 120 } } }), /剩余 0\.0%/);
		assert.match(formatUsage({ individualUsage: { plan: {} } }), /未提供/);
		assert.throws(() => formatUsage({}), /响应格式/);
		assert.throws(() => sessionCookie("broken-credential"), /凭据格式无效/);
		assert.equal(sessionCookie(token), `WorkosCursorSessionToken=${encodeURIComponent(`user_TEST123::${token}`)}`);
		await save({ cursor: credential });
		const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		runtime.registerProvider("cursor", {
			api: "openai-completions", baseUrl: "http://127.0.0.1:9/v1", models: [],
			oauth: {
				name: "Cursor",
				async login() { throw new Error("login must never start"); },
				async refreshToken() { return credential; },
				getApiKey() { return "synthetic-local-proxy-key"; },
			},
		});
		const registry = new ModelRegistry(runtime);
		globalThis.fetch = (async (url, options) => {
			assert.equal(String(url), "https://cursor.com/api/usage-summary");
			assert.equal(options?.redirect, "error", "never forward the credential across redirects");
			assert.ok(options?.signal);
			const cookie = new Headers(options?.headers).get("Cookie")!;
			assert.equal(cookie, sessionCookie(token));
			requests.push({ url: String(url), cookie });
			const reply = replies.shift(); assert.ok(reply, "unexpected request");
			return reply();
		}) as typeof fetch;
		const ok = () => Response.json(summary);
		replies = [ok];
		const sections = await cursorUsage(registry);
		assert.equal(requests.length, 1);
		assert.equal(sections.id, "cursor");
		assert.equal(sections.label, "Cursor");
		assert.equal(sections.detail, "pro");
		const text = renderUsageScreen(screenData([sections]), screenState, plainTheme, 80, 60).join("\n");
		assert.match(text, /78\.9%/);
		assert.match(text, /0\.0%/);

		await save({ cursor: { ...credential, expires: Date.now() - 1000 } });
		replies = [ok];
		const refreshProviders: string[] = [];
		const refreshed = await cursorUsage({
			async getProviderAuth(provider) {
				refreshProviders.push(provider);
				return registry.getProviderAuth(provider);
			},
		});
		assert.deepEqual(refreshProviders, ["cursor"], "expired OAuth must refresh through the registry");
		assert.deepEqual(refreshed, sections);

		await save({});
		requests.length = 0;
		assert.deepEqual(await cursorUsage(registry), { id: "cursor", label: "Cursor", metrics: [
			{ kind: "note", tone: "warning", text: "未登录" },
			{ kind: "note", tone: "dim", text: "执行 /login cursor 完成 OAuth 登录后重试" },
		] });
		assert.equal(requests.length, 0, "missing credentials never trigger a request");

		await save({ cursor: credential });
		for (const [reply, message] of [
			[() => new Response(null, { status: 401 }), "Cursor 用量查询失败（HTTP 401），请重试 /login cursor"],
			[() => new Response(null, { status: 403 }), "Cursor 用量查询失败（HTTP 403）"],
			[() => { throw new Error(token); }, "连接 Cursor 用量接口失败或超时，请检查网络后重试"],
			[() => new Response("not json"), "Cursor 用量接口未返回有效 JSON"],
			[() => Response.json({}), "Cursor 用量接口响应格式已变化，请查看 https://cursor.com/dashboard/spending"],
		] as const) {
			replies = [reply];
			await assert.rejects(() => cursorUsage(registry), error => {
				assert.ok(error instanceof Error);
				assert.equal(error.message, message);
				assert.ok(!error.message.includes(token), "errors never expose the OAuth token");
				return true;
			});
			assert.equal(replies.length, 0, "the expected request was consumed");
		}
		console.error("PASS: Cursor usage source builder (official cookie auth, formatting, sanitized membership, reset timestamps, themed width-safe screen, registry refresh, missing credentials, safe errors)");
	} catch (error) {
		console.error(error);
		throw error;
	} finally {
		globalThis.fetch = originalFetch;
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		await rm(dir, { recursive: true, force: true });
	}
}
