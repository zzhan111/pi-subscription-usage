import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initTheme, ModelRegistry, ModelRuntime, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { openrouterView, openrouterUsage, queryUsage } from "../extensions/ai-usage/openrouter.ts";
import { renderUsageScreen, type UsageSourceView } from "../extensions/usage-panel/panel.ts";

const screenData = (sources: UsageSourceView[]) => ({ sources, updated: new Date("2026-10-22T00:00:00Z"), history: {} });
const screenState = { graphs: false, focus: "main" as const, mainOffset: 0, sideOffset: 0 };

export default async function () {
	const dir = await mkdtemp(join(tmpdir(), "pi-openrouter-usage-check-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	const previousKey = process.env.OPENROUTER_API_KEY;
	const originalFetch = globalThis.fetch;
	process.env.PI_CODING_AGENT_DIR = dir;
	delete process.env.OPENROUTER_API_KEY;
	const authPath = join(dir, "auth.json");
	const oldKey = "sk-or-v1-synthetic-old";
	const save = (key?: string) => writeFile(authPath, JSON.stringify(key ? { openrouter: { type: "api_key", key } } : {}), { mode: 0o600 });
	let replies: (() => Response)[] = [];
	let expectedKey = oldKey;
	const requests: string[] = [];
	try {
		initTheme("dark", false);
		const theme = { fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`, bold: (text: string) => text, bg: (_color: string, text: string) => text } as unknown as Theme;
		await save();
		const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
		const registry = new ModelRegistry(runtime);
		globalThis.fetch = (async (url, options) => {
			const path = String(url).replace("https://openrouter.ai/api/v1/", "");
			assert.ok(["key", "credits"].includes(path), "only official read-only usage endpoints");
			assert.equal(options?.redirect, "error"); assert.ok(options?.signal);
			assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer ${expectedKey}`);
			requests.push(path);
			const reply = replies.shift(); assert.ok(reply, "unexpected request");
			return reply();
		}) as typeof fetch;
		const keyReply = (extra = {}) => () => Response.json({ data: { usage_daily: 1.2345, limit_remaining: 999, is_management_key: false, ...extra } });
		const creditsReply = () => () => Response.json({ data: { total_credits: 100, total_usage: 25.5 } });
		const http = (status: number) => () => new Response(null, { status });

		const missing = await openrouterUsage(registry);
		assert.equal(missing.id, "openrouter");
		assert.equal(missing.label, "OpenRouter");
		assert.deepEqual(missing.metrics[0], { kind: "note", tone: "warning", text: "未登录" });
		assert.match(JSON.stringify(missing), /providers\.openrouter\.apiKey/);
		assert.equal(requests.length, 0, "no resolvable key means no fetch");

		await save(oldKey);
		await registry.refresh({ allowNetwork: false });
		replies = [keyReply(), creditsReply()];
		const sections = await openrouterUsage(registry);
		assert.equal(sections.id, "openrouter");
		assert.equal(sections.label, "OpenRouter");
		assert.deepEqual(sections.metrics.slice(0, 2), [
			{ kind: "stat", label: "账户余额", value: "$74.5000", tone: "success" },
			{ kind: "field", label: "今日消费", value: "$1.2345" },
		]);
		const panel = renderUsageScreen(screenData([sections]), screenState, theme, 200, 60).join("\n");
		assert.match(panel, /74\.5000/); assert.match(panel, /1\.2345/);
		assert.match(panel, /UTC 00:00/); assert.match(panel, /今日消费/);
		assert.match(panel, /账户余额/); assert.match(panel, /仅限当前 API Key/);
		assert.ok(!panel.includes("999"), "key limit must never be mistaken for account balance");
		assert.equal(panel.match(/关闭/g)?.length, 2, "header and footer expose the close action");
		assert.equal(panel.match(/USD/g)?.length, 1, "currency belongs in the section heading, not every metric");
		assert.deepEqual(requests, ["key", "credits"]);
		assert.equal(replies.length, 0);

		for (const [responses, message] of [
			[[http(401)], /401/],
			[[keyReply(), http(403)], /权限不足.*账户余额/],
			[[keyReply({ is_management_key: true })], /普通 API Key/],
			[[keyReply({ usage_daily: null })], /不能当作 0/],
			[[keyReply(), () => Response.json({ data: {} })], /有效的账户余额/],
			[[() => new Response("not json")], /有效 JSON/],
			[[() => { throw new Error(oldKey); }], /网络后重试/],
			[[http(429)], /429/],
		] as const) {
			replies = [...responses];
			await assert.rejects(() => queryUsage(oldKey), error => {
				assert.ok(error instanceof Error);
				assert.match(error.message, message);
				assert.ok(!error.message.includes(oldKey), "never expose keys in errors");
				return true;
			});
			assert.equal(replies.length, 0, "all expected requests were consumed");
		}
		await assert.rejects(() => queryUsage("   "), /不能为空/);

		expectedKey = oldKey;
		replies = [keyReply({ usage_daily: 0 }), () => Response.json({ data: { total_credits: 1, total_usage: 2 } })];
		const view = await queryUsage(oldKey);
		assert.equal(view.today, 0); assert.equal(view.remaining, -1, "negative balances must not be hidden");
		for (const width of [100, 76, 60, 40, 24, 12, 8, 1]) {
			for (const line of renderUsageScreen(screenData([openrouterView(view)]), screenState, theme, width, 60)) assert.ok(visibleWidth(line) <= width);
		}
		for (const remaining of [0, -1]) {
			const balance = openrouterView({ ...view, remaining }).metrics[0];
			assert.ok(balance.kind === "stat" && balance.tone === "warning");
		}
		console.error("PASS: OpenRouter usage source builder (resolved and missing keys, mocked query errors, UTC/key scope, account balance, safe errors, narrow TUI)");
	} catch (error) {
		for (const remaining of [0, -1]) {
			const balance = openrouterView({ ...view, remaining }).metrics[0];
			assert.ok(balance.kind === "stat" && balance.tone === "warning");
		}
		console.error(error);
		throw error;
	} finally {
		globalThis.fetch = originalFetch;
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
		if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = previousKey;
		await rm(dir, { recursive: true, force: true });
	}
}
