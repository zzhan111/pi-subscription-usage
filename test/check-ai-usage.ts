import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, type ExtensionAPI, type ExtensionCommandContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import extension, { collectSources, SOURCES } from "../extensions/ai-usage/index.ts";
import { deepseekMetrics, parseDeepseekBalance } from "../extensions/ai-usage/deepseek.ts";
import { renderUsageScreen, UsageScreen, type UsageSourceView, type UsageScreenData, type UsageScreenState } from "../extensions/usage-panel/panel.ts";

export default async function () {
	const dir = await mkdtemp(join(tmpdir(), "pi-ai-usage-check-"));
	const previousEnv = { ...process.env };
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.GPT_USAGE_OPENAI_CODEX_HOME;
	const previousPath = process.env.PATH;
	const originalFetch = globalThis.fetch;
	for (const key of ["CLAUDE_USAGE_ACCOUNTS", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) delete process.env[key];
	process.env.CLAUDE_USAGE_ACCOUNTS = "[]";
	process.env.PI_CODING_AGENT_DIR = dir;
	process.env.GPT_USAGE_OPENAI_CODEX_HOME = join(dir, "codex-home");
	process.env.PATH = join(dir, "empty-bin");
	try {
		initTheme("dark", false);
		const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		const state: UsageScreenState = { focus: "main", mainOffset: 0, sideOffset: 0 };
		const reset = new Date("2030-01-01T12:00:00Z");
		const source: UsageSourceView = { id: "fixture", label: "Fixture", detail: "ACCOUNT DETAIL", metrics: [
			{ kind: "quota", label: "QUOTA", used: 78.9, reset },
			{ kind: "stat", label: "BALANCE", value: "$12.34", tone: "success" },
			{ kind: "field", label: "COUNT", value: "42" },
			{ kind: "note", text: "SIDEBAR NOTE" },
		] };
		const data: UsageScreenData = { sources: [source], updated: reset };
		const part = (line: string, start: number, end: number) => {
			let column = 0;
			return Array.from(line).filter(char => { const at = column; column += visibleWidth(char); return at >= start && column <= end; }).join("");
		};
		for (const width of [100, 76, 60, 40, 24, 12]) {
			const lines = renderUsageScreen(data, state, theme, width, 30);
			assert.equal(lines.length, 30, `full-window height at width ${width}`);
			assert.ok(lines.every(line => visibleWidth(line) <= width), `width safety at ${width}`);
			if (width >= 76) {
				const left = Math.max(34, Math.min(Math.round((width - 2) * 0.62), width - 28));
				assert.ok(lines.slice(1, -1).every(line => part(line, left + 1, left + 4) === " │ "));
				const main = lines.slice(2, -1).map(line => part(line, 1, left + 1)).join("\n");
				const side = lines.slice(2, -1).map(line => part(line, left + 4, width - 1)).join("\n");
				assert.ok(main.includes("QUOTA") && main.includes("78.9%"));
				for (const text of ["BALANCE", "COUNT", "SIDEBAR NOTE", "ACCOUNT DETAIL"]) {
					assert.ok(side.includes(text), `${text} belongs on the right`);
					assert.ok(!main.includes(text), `${text} never appears on the left`);
				}
				assert.ok(!side.includes("QUOTA") && !side.includes("█"), "quotas never appear on the right");
			} else assert.ok(lines.every(line => !line.includes(" │ ")), "width below 76 collapses");
		}
		assert.ok(renderUsageScreen(data, state, theme, 100, 11).every(line => !line.includes(" │ ")), "short terminal collapses");
		const bars: { color: string; text: string }[] = [];
		const focusTheme = {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			bg: (color: string, text: string) => { bars.push({ color, text }); return text; },
		} as unknown as Theme;
		const focusFrame = (focus: UsageScreenState["focus"]) => renderUsageScreen(data, { ...state, focus }, focusTheme, 100, 30);
		bars.length = 0; focusFrame("main");
		assert.deepEqual(bars.map(bar => bar.color), ["selectedBg"], "only the focused column carries a bar");
		assert.ok(bars[0].text.includes("1 额度与重置") && !bars[0].text.includes("套餐与余额"), "the main heading is the focused one");
		assert.equal(visibleWidth(bars[0].text), 61, "the focused bar spans its whole column");
		bars.length = 0; focusFrame("side");
		assert.deepEqual(bars.map(bar => bar.color), ["selectedBg"]);
		assert.ok(bars[0].text.includes("▸ 2 套餐与余额"), "Tab moves the bar to the sidebar");

		const frame = renderUsageScreen(data, state, theme, 100, 30);
		assert.ok(frame[0].includes("AI 用量 · 1 个额度 · 1 个余额 · 更新"));
		const tier = frame.findIndex(line => line.includes("QUOTA"));
		assert.ok(frame[tier].includes("78.9%"));
		assert.ok(frame[tier + 1].includes("█"));
		assert.ok(frame[tier + 2].includes("重置"));
		assert.ok(frame.at(-1)?.includes("[Tab] 切换视图   [↑/↓ 滚轮] 滚动   [r] 刷新   [Esc] 关闭"));
		const unknown = renderUsageScreen({ ...data, sources: [{ id: "unknown", label: "Unknown", metrics: [{ kind: "quota", label: "MISSING" }] }] }, state, theme, 100, 20).join("\n");
		assert.ok(unknown.includes("未提供") && !unknown.includes("█"), "missing quota never fills a bar");
		const colors: string[] = [];
		const colored = { fg: (color: string, text: string) => { if (text.endsWith("%")) colors.push(color); return text; }, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		renderUsageScreen({ ...data, sources: [{ id: "tones", label: "Tones", metrics: [69.9, 70, 90].map(used => ({ kind: "quota", label: "TONE", used })) }] }, state, colored, 100, 30);
		assert.deepEqual(colors, ["success", "warning", "error"]);

		let closed = 0;
		let renders = 0;
		const host = { terminal: { rows: 12 }, requestRender() { renders++; } };
		const scrollData: UsageScreenData = { ...data, sources: [{ ...source, metrics: Array.from({ length: 15 }, (_, i) => [
			{ kind: "quota" as const, label: `QUOTA-${i}`, used: i, reset },
			{ kind: "note" as const, text: `SIDE-${i}` },
		]).flat() }] };
		const screen = new UsageScreen(scrollData, theme, () => { closed++; }, host);
		const mainPart = (lines: string[]) => lines.slice(2, -1).map(line => part(line, 1, 62)).join("\n");
		const sidePart = (lines: string[]) => lines.slice(2, -1).map(line => part(line, 65, 99)).join("\n");
		const first = screen.render(100);
		screen.handleInput("\x1b[B");
		const mainScrolled = screen.render(100);
		assert.notEqual(mainPart(mainScrolled), mainPart(first));
		assert.equal(sidePart(mainScrolled), sidePart(first));
		screen.handleInput("\t");
		assert.ok(screen.render(100)[1].includes("▸ 2 套餐与余额"));
		screen.handleInput("j");
		const sideScrolled = screen.render(100);
		assert.equal(mainPart(sideScrolled), mainPart(mainScrolled));
		assert.notEqual(sidePart(sideScrolled), sidePart(mainScrolled));
		screen.handleInput("k");
		assert.equal(sidePart(screen.render(100)), sidePart(mainScrolled));
		const wheel = (x: number, delta: number) => screen.handleMouse({ type: "wheel", x, wheelDelta: delta } as TuiMouseEvent);
		const beforeWheel = screen.render(100);
		assert.deepEqual(wheel(10, 1), { handled: true });
		assert.notEqual(mainPart(screen.render(100)), mainPart(beforeWheel));
		assert.equal(sidePart(screen.render(100)), sidePart(beforeWheel));
		const beforeSideWheel = screen.render(100);
		assert.deepEqual(wheel(65, 1), { handled: true });
		assert.equal(mainPart(screen.render(100)), mainPart(beforeSideWheel));
		assert.notEqual(sidePart(screen.render(100)), sidePart(beforeSideWheel));
		assert.equal(screen.handleMouse({ type: "click" } as TuiMouseEvent), undefined);
		const boundaries = new UsageScreen(scrollData, theme, () => {}, host);
		const boundary = (x: number) => {
			const before = boundaries.render(100);
			boundaries.handleMouse({ type: "wheel", x, wheelDelta: 1 } as TuiMouseEvent);
			const after = boundaries.render(100);
			return { main: mainPart(after) !== mainPart(before), side: sidePart(after) !== sidePart(before), same: after.join("\n") === before.join("\n") };
		};
		assert.deepEqual(boundary(0), { main: true, side: false, same: false }, "the leading space scrolls the quota column");
		assert.deepEqual(boundary(61), { main: true, side: false, same: false }, "the last quota column cell scrolls the quota column");
		for (const cell of [62, 63, 64]) assert.ok(boundary(cell).same, `separator cell ${cell} ignores the wheel`);
		assert.deepEqual(boundary(65), { main: false, side: true, same: false }, "the first sidebar cell scrolls the sidebar");
		assert.ok(frame.some(line => line.includes("重置") && /（约 \d+ (天|小时|分钟)后）|（即将重置）/.test(line)), "the reset line carries the remaining time");
		assert.ok(!frame.join("\n").includes("趋势需"), "no sampling hint is rendered");
		for (const key of ["\x1b", "\r", "q"]) screen.handleInput(key);
		assert.equal(closed, 3);
		assert.ok(renders > 0);
		const narrow = new UsageScreen(scrollData, theme, () => {}, host);
		const narrowMain = narrow.render(60).join("\n");
		assert.ok(narrowMain.includes("▸ 1 额度与重置") && !narrowMain.includes("套餐与余额"), "a narrow terminal shows only the focused column");
		narrow.handleInput("\x1b[B");
		const scrolled = narrow.render(60).join("\n");
		assert.notEqual(scrolled, narrowMain, "the focused column scrolls on its own");
		narrow.handleInput("\t");
		const narrowSide = narrow.render(60).join("\n");
		assert.ok(narrowSide.includes("▸ 2 套餐与余额") && !narrowSide.includes("QUOTA"), "Tab shows the plans and balances view instead");
		narrow.handleInput("\t");
		assert.equal(narrow.render(60).join("\n"), scrolled, "each column keeps its own offset across Tab");
		narrow.handleMouse({ type: "wheel", x: 5, wheelDelta: 1 } as TuiMouseEvent);
		assert.notEqual(narrow.render(60).join("\n"), scrolled, "wheel scrolls the focused column in a narrow terminal");

		const hints = (ms: number) => renderUsageScreen({ ...data, sources: [{ ...source, metrics: [{ kind: "quota", label: "QUOTA", used: 1, reset: new Date(Date.now() + ms) }] }] }, state, theme, 100, 30).join("\n");
		assert.ok(hints(20 * 86_400_000 - 60_000).includes("（约 20 天后）"));
		assert.ok(hints(5 * 3_600_000 - 60_000).includes("（约 5 小时后）"));
		assert.ok(hints(30 * 60_000 - 1_000).includes("（约 30 分钟后）"));
		assert.ok(hints(-60_000).includes("（即将重置）"));

		await mkdir(process.env.GPT_USAGE_OPENAI_CODEX_HOME!);
		await mkdir(process.env.PATH!);
		await writeFile(join(process.env.GPT_USAGE_OPENAI_CODEX_HOME!, "auth.json"), "{}", { mode: 0o600 });
		const token = `test.${Buffer.from(JSON.stringify({ sub: "google-oauth2|user_TEST123" })).toString("base64url")}.synthetic`;
		const credential = { type: "oauth", access: token, refresh: "synthetic-refresh", expires: Date.now() + 3_600_000 };
		await writeFile(join(dir, "auth.json"), JSON.stringify({ cursor: credential, "openai-codex": credential }), { mode: 0o600 });
		const registry: Parameters<typeof collectSources>[0] = {
			async getProviderAuth(provider) { assert.equal(provider, "openai-codex"); throw new Error("synthetic OAuth failure"); },
			getProviderAuthStatus() { throw new Error("unexpected auth status lookup"); },
			async getApiKeyForProvider(provider) { assert.ok(["openrouter", "deepseek"].includes(provider)); return undefined; },
		};
		const requests: string[] = [];
		globalThis.fetch = (async (url, options) => {
			requests.push(String(url));
			assert.equal(String(url), "https://cursor.com/api/usage-summary");
			assert.equal(options?.redirect, "error");
			assert.equal(new Headers(options?.headers).get("Cookie"), `WorkosCursorSessionToken=${encodeURIComponent(`user_TEST123::${token}`)}`);
			return Response.json({ membershipType: "pro", individualUsage: { plan: { apiPercentUsed: 78.9333, autoPercentUsed: 12.5 } } });
		}) as typeof fetch;
		const accounts = ["a", "b"].map(id => ({ id, label: `合成${id.toUpperCase()}`, credentialSource: { kind: "native-file", directory: join(dir, `claude-${id}`) } }));
		for (const account of accounts) {
			await mkdir(account.credentialSource.directory);
			await writeFile(join(account.credentialSource.directory, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `synthetic-${account.id}`, expiresAt: Date.now() + 3_600_000, scopes: ["user:profile"] } }));
		}
		process.env.CLAUDE_USAGE_ACCOUNTS = JSON.stringify(accounts);
		const cursorFetch = globalThis.fetch;
		globalThis.fetch = (async (url, options) => {
			if (String(url) === "https://cursor.com/api/usage-summary") return cursorFetch(url, options);
			assert.ok(["https://api.anthropic.com/api/oauth/usage", "https://api.anthropic.com/api/oauth/profile"].includes(String(url)), "fixed synthetic route");
			const a = new Headers(options?.headers).get("Authorization") === "Bearer synthetic-a";
			assert.ok(a || new Headers(options?.headers).get("Authorization") === "Bearer synthetic-b", "synthetic credentials only");
			return Response.json(String(url).endsWith("profile") ? { account: { uuid: a ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222" } } : { five_hour: { utilization: a ? 96 : 25, resets_at: "2030-01-01T12:00:00Z" } });
		}) as typeof fetch;
		const accountViews = (await collectSources(registry)).filter(view => view.id.startsWith("claude:"));
		assert.deepEqual(accountViews.map(view => ({ id: view.id, label: view.label, used: view.metrics.filter(metric => metric.kind === "quota")[0]?.used })), [
			{ id: "claude:a", label: "Claude Code · 合成A", used: 96 },
			{ id: "claude:b", label: "Claude Code · 合成B", used: 25 },
		], "real registry must return two synthetic Claude account views");
		const claudeFrame = renderUsageScreen({ sources: accountViews, updated: reset }, state, theme, 120, 40).join("\n");
		for (const expected of ["Claude Code · 合成A", "Claude Code · 合成B", "96.0%", "25.0%", "未提供", "不是 API 账单"]) assert.ok(claudeFrame.includes(expected));
		for (const privateText of ["synthetic-a", "synthetic-b", "11111111-1111", "22222222-2222", dir]) assert.ok(!claudeFrame.includes(privateText));
		process.env.CLAUDE_USAGE_ACCOUNTS = "[]";
		requests.length = 0;
		assert.deepEqual(SOURCES.map(source => source.label), ["Cursor", "GPT / Codex", "Claude Code", "OpenRouter", "DeepSeek"]);
		const kept: UsageSourceView = { id: "kept", label: "Kept", metrics: [{ kind: "quota", label: "SURVIVES", used: 5 }] };
		const collected = await collectSources(registry, [
			{ label: "first", async load() { await new Promise(resolve => setImmediate(resolve)); return [kept]; } },
			{ label: "failing source", async load() { throw new Error("source exploded"); } },
		]);
		assert.deepEqual(collected, [kept, { id: "failing source", label: "failing source", metrics: [{ kind: "note", tone: "error", text: "source exploded" }] }]);
		const failureFrame = renderUsageScreen({ ...data, sources: collected }, state, theme, 100, 30);
		assert.ok(mainPart(failureFrame).includes("SURVIVES"));
		assert.ok(sidePart(failureFrame).includes("source exploded"));
		assert.ok(!mainPart(failureFrame).includes("source exploded"));
		assert.deepEqual(requests, []);

		{
			// Esc while loading closes at once and a late result is dropped; r re-queries over shown data.
			let release!: (value: UsageScreenData) => void;
			let loads = 0;
			let closedEarly = 0;
			const slow = () => { loads++; return new Promise<UsageScreenData>(resolve => { release = resolve; }); };
			const pending = new UsageScreen(undefined, theme, () => { closedEarly++; }, { terminal: { rows: 30 }, requestRender() {} }, slow);
			pending.handleInput("j");
			pending.handleInput("\x1b");
			assert.equal(closedEarly, 1);
			release(data);
			await new Promise(resolve => setTimeout(resolve, 0));
			assert.ok(pending.render(100).join("\n").includes("正在查询"), "result after cancel is not shown");
			const refreshing = new UsageScreen(data, theme, () => {}, { terminal: { rows: 30 }, requestRender() {} }, slow);
			assert.equal(loads, 1, "a screen given data does not query on open");
			refreshing.handleInput("r");
			refreshing.handleInput("r");
			assert.equal(loads, 2, "r starts one query; repeats while loading are ignored");
			assert.ok(refreshing.render(100)[0].includes("正在刷新"));
			assert.ok(refreshing.render(100).join("\n").includes("QUOTA"), "old data stays visible while refreshing");
			release({ ...data, updated: new Date("2031-01-01T00:00:00Z") });
			await new Promise(resolve => setTimeout(resolve, 0));
			assert.ok(!refreshing.render(100)[0].includes("正在刷新"));
		}

		let handler!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
		const commands: string[] = [];
		extension({ registerCommand(name, options) { commands.push(name); handler = options.handler as typeof handler; } } as ExtensionAPI);
		assert.deepEqual(commands, ["ai-usage"]);
		const notices: { text: string; level: string }[] = [];
		let screens = 0;
		const ctx = { mode: "tui", modelRegistry: registry, ui: {
			notify(text: string, level: string) { notices.push({ text, level }); },
			custom(factory: Function, options: unknown) {
				assert.deepEqual(options, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 } });
				return new Promise<void>(async resolve => {
					const component = factory({ terminal: { rows: 60 }, requestRender() {} }, theme, {}, resolve);
					assert.ok(component instanceof UsageScreen);
					// Opens before the query finishes: a loading frame whose footer offers cancel, not the data footer.
					const loading = component.render(120);
					assert.equal(loading.length, 60);
					assert.ok(loading.join("\n").includes("正在查询"));
					assert.ok(!loading.at(-1).includes("[Tab]"));
					await component.reload();
					const rendered = component.render(120);
					assert.equal(rendered.length, 60);
					const text = rendered.join("\n");
					for (const expected of ["AI 用量", "Cursor", "ChatGPT Codex", "ChatGPT 订阅", "Claude Code · 合成A", "Claude Code · 合成B", "96.0%", "25.0%", "OpenRouter", "DeepSeek", "78.9%", "12.5%"]) assert.ok(text.includes(expected), expected);
					screens++;
					component.handleInput("q");
				});
			},
		} } as unknown as ExtensionCommandContext;
		process.env.CLAUDE_USAGE_ACCOUNTS = JSON.stringify(accounts);
		await handler("", ctx);
		assert.equal(screens, 1);
		assert.deepEqual(notices, []);
		assert.deepEqual(requests, ["https://cursor.com/api/usage-summary"]);
		await handler("", { ...ctx, mode: "rpc" } as unknown as ExtensionCommandContext);
		assert.deepEqual(notices, [{ text: "请在 Pi 交互界面运行 /ai-usage", level: "error" }]);
		assert.equal(screens, 1);
		assert.equal(requests.length, 1);

		const balance = parseDeepseekBalance({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "12.34", granted_balance: "2.00", topped_up_balance: "10.34" }] });
		assert.deepEqual(balance, { isAvailable: true, currency: "CNY", total: 12.34, granted: 2, toppedUp: 10.34 });
		const unavailable = parseDeepseekBalance({ is_available: false, balance_infos: [{ currency: "CNY", total_balance: "未定义", granted_balance: "not-a-number", topped_up_balance: "NaN" }] });
		assert.deepEqual(unavailable, { isAvailable: false, currency: "CNY", total: undefined, granted: undefined, toppedUp: undefined });
		const metrics = deepseekMetrics(unavailable);
		assert.deepEqual(metrics.at(-1), { kind: "note", tone: "error", text: "账户不可用：余额不足或 Key 受限" });
		const balanceScreen = renderUsageScreen({ ...data, sources: [{ id: "deepseek", label: "DeepSeek", metrics }] }, state, theme, 100, 30).join("\n");
		assert.equal(balanceScreen.match(/未提供/g)?.length, 3);
		assert.ok(!balanceScreen.includes("¥0.00"));
		for (const wrong of [null, {}, { is_available: true, balance_infos: [] }, { is_available: true, balance_infos: [{ currency: "" }] }]) assert.throws(() => parseDeepseekBalance(wrong), { message: "DeepSeek 余额接口响应格式已变化" });
		console.error("PASS: AI usage (full-window columns, metric partition, tiers, reset hints, keyboard and mouse, ordered source isolation, closing keys, non-TUI guard, DeepSeek parsing)");
	} finally {
		globalThis.fetch = originalFetch;
		for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
		Object.assign(process.env, previousEnv);
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
		if (previousHome === undefined) delete process.env.GPT_USAGE_OPENAI_CODEX_HOME; else process.env.GPT_USAGE_OPENAI_CODEX_HOME = previousHome;
		if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
		await rm(dir, { recursive: true, force: true });
	}
}
