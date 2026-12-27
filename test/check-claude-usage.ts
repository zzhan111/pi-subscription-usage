import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { claudeUsages, claudeViews, collectClaudeUsage, parseClaudeUsage, readClaudeAccounts, type ClaudeAccount, type ClaudeObservation } from "../extensions/ai-usage/claude.ts";
import { renderUsageScreen } from "../extensions/usage-panel/panel.ts";

export default async function () {
	const dir = await mkdtemp(join(tmpdir(), "pi-claude-usage-check-"));
	const previousEnv = { ...process.env };
	const originalFetch = globalThis.fetch;
	const originalRead = fs.createReadStream;
	const originalLog = console.log;
	const originalError = console.error;
	const output: unknown[][] = [];
	const seen: string[] = [];
	const signals: AbortSignal[] = [];
	const observedAt = new Date("2030-01-01T00:00:00Z");
	const reset = "2030-01-01T12:00:00Z";
	const uuidA = "abcdefab-1234-4234-8234-123456789abc";
	const uuidB = "bbbbbbbb-1234-4234-8234-123456789abc";
	const token = (id: string) => `ACCESS-CANARY-${id}`;
	const oauth = (id: string) => ({ accessToken: token(id), expiresAt: Date.now() + 3_600_000, scopes: ["user:profile"], refreshToken: "REFRESH-CANARY" });
	const account = (id: string): ClaudeAccount => ({ id, label: `合成${id.toUpperCase()}`, credentialSource: { kind: "native-file", directory: join(dir, `PATH-CANARY-${id}`) } });
	const accounts = [account("a"), account("b")];
	const save = async (a: ClaudeAccount, value: unknown) => {
		await mkdir(a.credentialSource.directory, { recursive: true });
		await writeFile(join(a.credentialSource.directory, ".credentials.json"), typeof value === "string" ? value : JSON.stringify(value));
	};
	const usage = (used = 96) => ({ five_hour: { utilization: used, resets_at: reset }, seven_day: { utilization: 34 }, extra_usage: { used_credits: 999 }, email: "EMAIL-CANARY@example.invalid" });
	let route: (path: string, id: string) => Response | Promise<Response> = (path, id) => Response.json(path === "usage" ? usage(id === "a" ? 96 : 25) : { account: { uuid: id === "a" ? uuidA : uuidB }, email: "EMAIL-CANARY@example.invalid" });
	const defaultRoute = route;
	const status = (observation: ClaudeObservation) => observation.status + ("reason" in observation ? `/${observation.reason}` : "cause" in observation ? `/${observation.cause}` : "");
	const allPublic: unknown[] = [];
	const stallBudgetMs = 1_000;
	try {
		for (const key of ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) delete process.env[key];
		process.env.CLAUDE_USAGE_ACCOUNTS = "[]";
		console.log = (...args) => { output.push(args); };
		console.error = (...args) => { output.push(args); };
		globalThis.fetch = (async (url, options) => {
			const href = String(url);
			assert.ok(["https://api.anthropic.com/api/oauth/usage", "https://api.anthropic.com/api/oauth/profile"].includes(href), "fixed host and paths only");
			assert.equal(options?.method, "GET");
			assert.equal(options?.redirect, "error");
			assert.ok(options?.signal);
			signals.push(options.signal);
			const headers = new Headers(options.headers);
			assert.equal(headers.get("Accept"), "application/json");
			assert.equal(headers.get("anthropic-beta"), "oauth-2025-04-20");
			assert.equal(headers.get("User-Agent"), "pi-ai-usage/1");
			assert.equal(headers.get("Cookie"), null);
			const id = ["a", "b", "c"].find(id => headers.get("Authorization") === `Bearer ${token(id)}`);
			assert.ok(id, "synthetic token only");
			const path = href.split("/").at(-1)!;
			seen.push(`${id}:${path}`);
			return route(path, id);
		}) as typeof fetch;
		const configError = { status: "error", cause: "config" };
		const defaultDirectory = (env: NodeJS.ProcessEnv) => {
			const result = readClaudeAccounts(env, "/synthetic-home");
			assert.equal(result.status, "ok");
			return result.status === "ok" ? result.accounts[0].credentialSource.directory : "";
		};
		assert.equal(defaultDirectory({}), "/synthetic-home/.claude");
		assert.equal(defaultDirectory({ CLAUDE_CONFIG_DIR: "" }), "/synthetic-home/.claude");
		assert.equal(defaultDirectory({ CLAUDE_CONFIG_DIR: "relative-config" }), resolve("relative-config"));
		assert.equal(defaultDirectory({ CLAUDE_CONFIG_DIR: "~/normal" }), "/synthetic-home/normal");
		assert.equal(defaultDirectory({ CLAUDE_CONFIG_DIR: "/normal", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/secure" }), "/secure");
		assert.equal(defaultDirectory({ CLAUDE_CONFIG_DIR: "/normal", CLAUDE_SECURESTORAGE_CONFIG_DIR: "" }), "/synthetic-home/.claude");
		assert.equal(defaultDirectory({ CLAUDE_SECURESTORAGE_CONFIG_DIR: "relative-e\u0301" }), resolve("relative-é"));
		assert.deepEqual(readClaudeAccounts({ CLAUDE_USAGE_ACCOUNTS: "[]" }), { status: "ok", accounts: [] });
		const explicit = { ...accounts[0], label: "  合成A  ", credentialSource: { kind: "native-file", directory: "~/explicit/../native" } };
		assert.deepEqual(readClaudeAccounts({ CLAUDE_USAGE_ACCOUNTS: JSON.stringify([explicit]), CLAUDE_CONFIG_DIR: "/ignored", CLAUDE_SECURESTORAGE_CONFIG_DIR: "/ignored" }, "/synthetic-home"), {
			status: "ok", accounts: [{ ...accounts[0], credentialSource: { kind: "native-file", directory: "/synthetic-home/native" } }],
		});
		for (const invalid of ["", "broken JSON-CANARY", "null", "{}", JSON.stringify([{ ...accounts[0], token: "CONFIG-CANARY" }]),
			JSON.stringify([{ ...accounts[0], id: "bad id" }]), JSON.stringify([accounts[0], accounts[0]]),
			JSON.stringify([accounts[0], { ...accounts[1], label: " 合成A " }]),
			JSON.stringify(Array.from({ length: 9 }, (_, i) => account(`x${i}`))),
			...["", "x".repeat(25), "bad\u202e", "bad\x1b[31m", "bad\u200b"].map(label => JSON.stringify([{ ...accounts[0], label }])),
			...["relative", "~", "~other/path", "/bad\0path", "~/a/$HOME", "~/`pwd`"].map(directory => JSON.stringify([{ ...accounts[0], credentialSource: { kind: "native-file", directory } }])),
			JSON.stringify([{ ...accounts[0], credentialSource: { kind: "pi-provider", directory: "/native" } }]),
			JSON.stringify([{ ...accounts[0], credentialSource: { ...accounts[0].credentialSource, accessToken: "CONFIG-CANARY" } }]),
		]) assert.deepEqual(readClaudeAccounts({ CLAUDE_USAGE_ACCOUNTS: invalid }), configError);
		assert.deepEqual(await claudeUsages(), []);
		process.env.CLAUDE_USAGE_ACCOUNTS = JSON.stringify([accounts[0], { ...accounts[1], password: "CONFIG-CANARY" }]);
		assert.deepEqual(await claudeUsages(), [{ id: "claude:config", label: "Claude Code", metrics: [{ kind: "note", tone: "error", text: "Claude Code 账号配置无效，请检查 CLAUDE_USAGE_ACCOUNTS" }] }]);
		assert.deepEqual(seen, [], "whole config validates before any credentials or requests");

		for (const used of [0, 96, 125]) {
			const parsed = parseClaudeUsage({ five_hour: { utilization: used, resets_at: reset }, ignored: "BODY-CANARY" }, observedAt);
			assert.deepEqual(parsed, { status: "ok", observedAt, windows: [{ key: "five_hour", used, reset: new Date(reset) }] });
		}
		for (const utilization of ["96", null, -1, NaN, Infinity, undefined]) {
			assert.deepEqual(parseClaudeUsage({ five_hour: { utilization, resets_at: reset } }, observedAt), { status: "ok", observedAt, windows: [{ key: "five_hour", used: undefined, reset: new Date(reset) }] });
		}
		for (const resets_at of ["2030-01-01T12:00:00", "not a date", "2030-13-01T12:00:00Z", null, 123]) {
			assert.deepEqual(parseClaudeUsage({ five_hour: { utilization: 0, resets_at } }, observedAt), { status: "ok", observedAt, windows: [{ key: "five_hour", used: 0, reset: undefined }] });
		}
		assert.deepEqual(parseClaudeUsage({ seven_day_sonnet: { utilization: 12, resets_at: "2030-01-01T14:00:00+02:00" } }, observedAt), { status: "ok", observedAt, windows: [{ key: "seven_day_sonnet", used: 12, reset: new Date(reset) }] });
		for (const data of [{}, { five_hour: {} }, { five_hour: null }, { seven_day: { utilization: "0" } }, { extra_usage: { utilization: 100 } }]) assert.deepEqual(parseClaudeUsage(data, observedAt), { status: "unavailable", reason: "no-windows" });
		for (const data of [null, [], 1, { five_hour: [] }, { seven_day: "bad" }, { five_hour: { utilization: 96 }, seven_day: 2 }]) assert.deepEqual(parseClaudeUsage(data, observedAt), { status: "error", cause: "format" });

		for (const a of accounts) await save(a, { claudeAiOauth: oauth(a.id), metadata: "BODY-CANARY" });
		const before = await Promise.all(accounts.map(a => readFile(join(a.credentialSource.directory, ".credentials.json"))));
		const entries = await Promise.all(accounts.map(a => readdir(a.credentialSource.directory)));
		route = async (path, id) => {
			if (id === "a") await new Promise(done => setTimeout(done, 20));
			return defaultRoute(path, id);
		};
		let snapshots = await collectClaudeUsage(accounts);
		assert.deepEqual(snapshots.map(s => [s.account, s.observation.status === "ok" ? s.observation.windows[0].used : s.observation.status, s.identity]), [
			[{ id: "a", label: "合成A" }, 96, { status: "verified", representativeId: "a" }],
			[{ id: "b", label: "合成B" }, 25, { status: "verified", representativeId: "b" }],
		]);
		let views = claudeViews(snapshots);
		assert.deepEqual(views.map(v => [v.id, v.label]), [["claude:a", "Claude Code · 合成A"], ["claude:b", "Claude Code · 合成B"]]);
		allPublic.push(snapshots, views);
		route = (path, id) => path === "usage" ? Response.json(usage(id === "a" ? 0 : 125)) : defaultRoute(path, id);
		process.env.CLAUDE_USAGE_ACCOUNTS = JSON.stringify(accounts);
		views = await claudeUsages();
		assert.deepEqual(views.map(v => v.metrics.filter(m => m.kind === "quota")[0].used), [0, 125], "manual load rereads and preserves attribution");
		assert.ok(views.every(v => v.metrics.every(m => m.kind !== "stat")), "no balances or totals");
		assert.equal((await Promise.all(accounts.map(a => readFile(join(a.credentialSource.directory, ".credentials.json"))))).every((bytes, i) => bytes.equals(before[i])), true, "collection and refresh leave credentials unchanged");
		initTheme("dark", false);
		const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
		for (const width of [120, 76, 75, 40, 24, 12, 1]) {
			const lines = renderUsageScreen({ sources: views, updated: observedAt }, { focus: "main", mainOffset: 0, sideOffset: 0 }, theme, width, 100);
			assert.ok(lines.every(line => visibleWidth(line) <= width));
			allPublic.push(lines);
			if (width === 120) assert.ok(lines.join("\n").includes("125.0%") && lines.join("\n").includes("0.0%"));
		}
		await save(account("c"), { claudeAiOauth: oauth("c") });
		route = (path, id) => Response.json(path === "usage" ? usage() : { account: { uuid: id === "b" ? uuidB : uuidA.toUpperCase() } });
		snapshots = await collectClaudeUsage([...accounts, account("c")]);
		assert.deepEqual(snapshots.map(s => s.identity), [{ status: "verified", representativeId: "a" }, { status: "verified", representativeId: "b" }, { status: "verified", representativeId: "a" }]);
		assert.match(JSON.stringify(claudeViews(snapshots)), /与 合成A 为同一 Claude Code 账号，不能作为独立账号重复计算/);
		allPublic.push(snapshots, claudeViews(snapshots));
		for (const badProfile of [new Response("BODY-CANARY", { status: 503 }), Response.json({ account: { uuid: "not-uuid" } }), new Response("BODY-CANARY"), new Response("x".repeat(256 * 1024 + 1))]) {
			route = (path, id) => path === "profile" && id === "b" ? badProfile : defaultRoute(path, id);
			snapshots = await collectClaudeUsage(accounts);
			assert.deepEqual(snapshots.map(s => status(s.observation)), ["ok", "ok"]);
			assert.deepEqual(snapshots[1].identity, { status: "unknown" });
			assert.match(JSON.stringify(claudeViews(snapshots)), /未能验证账号同一性/);
			allPublic.push(snapshots, claudeViews(snapshots));
		}
		route = defaultRoute;
		seen.length = 0;
		snapshots = await collectClaudeUsage([accounts[0]]);
		assert.deepEqual(seen, ["a:usage"]);
		assert.deepEqual(snapshots[0].identity, { status: "unknown" });
		assert.ok(!JSON.stringify(claudeViews(snapshots)).includes("未能验证"));

		const bad = account("b");
		for (const [value, expected] of [
			[null, "error/credential-format"], ["bad JSON-CANARY", "error/credential-format"], [{}, "unavailable/unsupported"],
			[{ claudeAiOauth: null }, "error/credential-format"], [{ claudeAiOauth: {} }, "unavailable/missing"],
			...["", undefined].map(accessToken => [{ claudeAiOauth: { ...oauth("b"), accessToken } }, "unavailable/missing"]),
			...[null, 1, "unsafe\r\nHEADER-CANARY"].map(accessToken => [{ claudeAiOauth: { ...oauth("b"), accessToken } }, "error/credential-format"]),
			...["tomorrow", null].map(expiresAt => [{ claudeAiOauth: { ...oauth("b"), expiresAt } }, "error/credential-format"]),
			[{ claudeAiOauth: { ...oauth("b"), expiresAt: Date.now() - 1 } }, "auth/expired"],
			...["user:profile", [1], null].map(scopes => [{ claudeAiOauth: { ...oauth("b"), scopes } }, "error/credential-format"]),
			[{ claudeAiOauth: { ...oauth("b"), scopes: ["other"] } }, "unavailable/scope"],
			["x".repeat(1024 * 1024 + 1), "error/credential-format"],
		] as [unknown, string][]) {
			await save(bad, value);
			seen.length = 0;
			snapshots = await collectClaudeUsage(accounts);
			assert.deepEqual(snapshots.map(s => status(s.observation)), ["ok", expected]);
			assert.deepEqual(seen.sort(), ["a:profile", "a:usage"]);
			allPublic.push(snapshots, claudeViews(snapshots));
		}
		await rm(join(bad.credentialSource.directory, ".credentials.json"));
		assert.equal(status((await collectClaudeUsage(accounts))[1].observation), "unavailable/missing");
		await mkdir(join(bad.credentialSource.directory, ".credentials.json"));
		assert.equal(status((await collectClaudeUsage(accounts))[1].observation), "error/credential-read");
		await rm(join(bad.credentialSource.directory, ".credentials.json"), { recursive: true });
		await save(bad, before[1].toString("utf8"));

		for (const http of [401, 403, 429, 503, 302]) {
			route = (path, id) => path === "usage" && id === "b" ? new Response("BODY-CANARY", { status: http }) : defaultRoute(path, id);
			snapshots = await collectClaudeUsage(accounts);
			assert.deepEqual(snapshots[1].observation, http === 401 || http === 403 ? { status: "auth", reason: "denied", http } : { status: "error", cause: "http", http });
			assert.equal(snapshots[0].observation.status, "ok");
			assert.deepEqual(snapshots[1].identity, { status: "verified", representativeId: "b" });
			allPublic.push(snapshots, claudeViews(snapshots));
		}
		for (const [response, expected] of [
			[() => { throw new Error("EXCEPTION-CANARY"); }, "error/network"],
			[() => new Response("BODY-CANARY"), "error/format"],
			[() => new Response("x".repeat(256 * 1024 + 1)), "error/format"],
			[() => Response.json([]), "error/format"],
			[() => Response.json({ five_hour: [] }), "error/format"],
			[() => Response.json({ five_hour: {} }), "unavailable/no-windows"],
		] as [() => Response, string][]) {
			route = (path, id) => path === "usage" && id === "b" ? response() : defaultRoute(path, id);
			snapshots = await collectClaudeUsage(accounts);
			assert.deepEqual(snapshots.map(s => status(s.observation)), ["ok", expected]);
			allPublic.push(snapshots, claudeViews(snapshots));
		}
		for (const mode of ["headers", "body", "profile", "error-body"]) {
			let cancelled = false;
			route = (path, id) => {
				if (id === "a" || (mode === "profile" ? path === "usage" : path === "profile")) return defaultRoute(path, id);
				if (mode === "headers") return new Promise(() => {});
				return new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; return new Promise(() => {}); } }), mode === "error-body" ? { status: 503 } : {});
			};
			const start = Date.now();
			snapshots = await collectClaudeUsage(accounts, { timeoutMs: stallBudgetMs });
			assert.ok(Date.now() - start < stallBudgetMs * 3, "one account deadline covers concurrent headers and bodies");
			assert.deepEqual(snapshots.map(s => status(s.observation)), ["ok", mode === "profile" ? "ok" : mode === "error-body" ? "error/http" : "error/timeout"]);
			if (mode !== "headers") assert.equal(cancelled, true, "dispose body without awaiting stalled cancellation");
			if (mode === "profile") assert.deepEqual(snapshots[1].identity, { status: "unknown" });
			allPublic.push(snapshots, claudeViews(snapshots));
		}
		route = defaultRoute;
		let stalledRead: PassThrough | undefined;
		fs.createReadStream = ((path, options) => {
			if (String(path) !== join(bad.credentialSource.directory, ".credentials.json")) return originalRead(path, options);
			stalledRead = new PassThrough();
			const signal = typeof options === "object" ? options?.signal : undefined;
			signal?.addEventListener("abort", () => stalledRead!.destroy(new Error("EXCEPTION-CANARY")), { once: true });
			return stalledRead;
		}) as typeof fs.createReadStream;
		syncBuiltinESMExports();
		seen.length = 0;
		const readStart = Date.now();
		snapshots = await collectClaudeUsage(accounts, { timeoutMs: stallBudgetMs });
		assert.ok(Date.now() - readStart < stallBudgetMs * 3, "credential read stall is bounded by the same deadline");
		assert.deepEqual(snapshots.map(s => status(s.observation)), ["ok", "error/timeout"]);
		assert.equal(stalledRead?.destroyed, true);
		assert.deepEqual(seen.sort(), ["a:profile", "a:usage"]);
		fs.createReadStream = originalRead;
		syncBuiltinESMExports();
		assert.ok(signals.every(signal => signal.aborted), "owned request signals released");
		assert.equal((await Promise.all(accounts.map(a => readFile(join(a.credentialSource.directory, ".credentials.json"))))).every((bytes, i) => bytes.equals(before[i])), true, "native auth bytes unchanged");
		assert.deepEqual(await Promise.all(accounts.map(a => readdir(a.credentialSource.directory))), entries, "no auth-state files added");
		allPublic.push(output);
		const publicText = JSON.stringify(allPublic);
		for (const canary of [token("a"), token("b"), "REFRESH-CANARY", "EMAIL-CANARY", uuidA, uuidB, createHash("sha256").update(uuidA).digest("hex"), "PATH-CANARY", "BODY-CANARY", "EXCEPTION-CANARY", "CONFIG-CANARY"]) assert.ok(!publicText.includes(canary), "private canary absent from results, rendered text, and logs");
		assert.deepEqual(output, [], "collector never logs raw failures");
	} finally {
		globalThis.fetch = originalFetch;
		fs.createReadStream = originalRead;
		syncBuiltinESMExports();
		console.log = originalLog;
		console.error = originalError;
		for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
		Object.assign(process.env, previousEnv);
		await rm(dir, { recursive: true, force: true });
	}
	console.error("PASS: Claude usage (synthetic configuration, attribution, refresh, identity groups, bad-peer isolation, bounded read-only I/O, safe failures, partial metrics, privacy, panel widths)");
}
