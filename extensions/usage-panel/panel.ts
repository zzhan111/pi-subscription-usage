import type { Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

export type Tone = "text" | "muted" | "dim" | "success" | "warning" | "error";
export type Metric =
	| { kind: "quota"; label: string; used?: number; reset?: Date }
	| { kind: "stat"; label: string; value?: string; tone?: Tone }
	| { kind: "field"; label: string; value?: string }
	| { kind: "note"; text: string; tone?: Tone };
export type UsageSourceView = { id: string; label: string; detail?: string; metrics: Metric[] };
export type UsageScreenState = { focus: "main" | "side"; mainOffset: number; sideOffset: number };
export type UsageScreenData = { sources: UsageSourceView[]; updated: Date };

const TERMINAL_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export function plainText(value: string, maxLength = 40): string {
	return Array.from(value.replace(TERMINAL_SEQUENCE, "").replace(INVISIBLE, "")).slice(0, maxLength).join("");
}

const FOOTER = "[Tab] 切换视图   [↑/↓ 滚轮] 滚动   [r] 刷新   [Esc] 关闭";
// Different from FOOTER on purpose: callers (and the tmux check) wait for FOOTER to mean "data shown".
const LOADING_FOOTER = "[Esc] 取消";
const VIEW = { main: "1 额度与重置", side: "2 套餐与余额" } as const;
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));
const tone = (used: number): Tone => used >= 90 ? "error" : used >= 70 ? "warning" : "success";
const fit = (text: string, width: number) => truncateToWidth(text, Math.max(0, width), "", true);

function geometry(width: number, height: number) {
	const inner = Math.max(1, width - 2);
	const split = width >= 76 && height >= 12;
	const left = split ? clamp(Math.round(inner * 0.62), 34, inner - 26) : inner;
	return { split, left, right: split ? inner - left - 3 : inner, body: Math.max(0, height - 3) };
}

function columns(data: UsageScreenData, theme: Theme, left: number, right: number) {
	const main: string[] = [];
	const side: string[] = [];
	const push = (target: string[], text: string, width: number) => target.push(...wrapTextWithAnsi(text, Math.max(1, width)));
	for (const source of data.sources) {
		const quotas = source.metrics.filter(metric => metric.kind === "quota");
		if (quotas.length) {
			if (main.length) main.push("");
			push(main, theme.fg("accent", theme.bold(plainText(source.label))), left);
			quotas.forEach((quota, index) => {
				if (index) main.push("");
				const percent = quota.used === undefined ? theme.fg("dim", "未提供") : theme.fg(tone(quota.used), theme.bold(`${quota.used.toFixed(1)}%`));
				const labelWidth = Math.max(0, left - visibleWidth(percent) - 1);
				main.push(fit(theme.fg("text", plainText(quota.label)), labelWidth) + " " + percent);
				const filled = quota.used === undefined ? 0 : clamp(Math.round(clamp(quota.used, 0, 100) / 100 * left), quota.used > 0 ? 1 : 0, quota.used < 100 ? left - 1 : left);
				main.push(theme.fg(quota.used === undefined ? "dim" : tone(quota.used), "█".repeat(filled)) + theme.fg("dim", "░".repeat(left - filled)));
				push(main, theme.fg("muted", "重置 ") + theme.fg(quota.reset ? "text" : "dim", quota.reset ? quota.reset.toLocaleString("zh-CN", { hour12: false }) + resetHint(quota.reset) : "未提供"), left);
			});
		}
		const others = source.metrics.filter(metric => metric.kind !== "quota");
		if (others.length || source.detail) {
			if (side.length) side.push("");
			push(side, theme.fg("accent", theme.bold(plainText(source.label))), right);
			if (source.detail) push(side, theme.fg("muted", plainText(source.detail, 200)), right);
			for (const metric of others) {
				if (metric.kind === "note") push(side, theme.fg(metric.tone ?? "text", plainText(metric.text, 2000)), right);
				else push(side, theme.fg("muted", `${plainText(metric.label)}  `) + theme.fg(metric.value === undefined ? "dim" : metric.kind === "stat" ? metric.tone ?? "text" : "text", metric.value === undefined ? "未提供" : plainText(metric.value, 200)), right);
			}
		}
	}
	return { main, side };
}

function resetHint(reset: Date): string {
	const ms = reset.getTime() - Date.now();
	if (ms >= 86_400_000) return `（约 ${Math.ceil(ms / 86_400_000)} 天后）`;
	if (ms >= 3_600_000) return `（约 ${Math.ceil(ms / 3_600_000)} 小时后）`;
	return ms > 0 ? `（约 ${Math.ceil(ms / 60_000)} 分钟后）` : "（即将重置）";
}

function heading(label: string, focused: boolean, theme: Theme, width: number): string {
	const text = fit(` ${focused ? "▸" : " "} ${label} `, width);
	if (!focused) return theme.fg("muted", text);
	const padded = text + " ".repeat(Math.max(0, width - visibleWidth(text)));
	return theme.bg("selectedBg", theme.fg("accent", theme.bold(padded)));
}

function renderLoading(theme: Theme, width: number, height: number): string[] {
	const lines = [fit(theme.fg("accent", theme.bold("AI 用量")) + theme.fg("muted", " · 正在查询…"), width)];
	if (height === 1) return lines;
	for (let row = 0; row < height - 2; row++) lines.push(row === 1 ? fit(theme.fg("muted", " 正在向各来源查询用量，最长约 20 秒"), width) : "");
	lines.push(fit(theme.fg("dim", LOADING_FOOTER), width));
	return lines;
}

/** `data` undefined renders the first-load frame; `refreshing` marks a reload over existing data. */
export function renderUsageScreen(data: UsageScreenData | undefined, state: UsageScreenState, theme: Theme, width: number, height: number, refreshing = false): string[] {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return [];
	width = Math.floor(width);
	height = Math.floor(height);
	if (!data) return renderLoading(theme, width, height);
	const { split, left, right, body } = geometry(width, height);
	const { main, side } = columns(data, theme, left, right);
	const quotas = data.sources.reduce((count, source) => count + source.metrics.filter(metric => metric.kind === "quota").length, 0);
	const stats = data.sources.reduce((count, source) => count + source.metrics.filter(metric => metric.kind === "stat").length, 0);
	const time = data.updated.toLocaleTimeString("zh-CN", { hour12: false });
	let header = theme.fg("accent", theme.bold("AI 用量")) + theme.fg("muted", ` · ${quotas} 个额度 · ${stats} 个余额 · ${refreshing ? "正在刷新…" : `更新 ${time}`}`);
	const hints = theme.fg("dim", "[Esc] 关闭");
	if (visibleWidth(header) + visibleWidth(hints) + 3 <= width) header += " ".repeat(width - visibleWidth(header) - visibleWidth(hints)) + hints;
	const lines = [fit(header, width)];
	if (height === 1) return lines;
	if (height > 2) {
		lines.push(fit(" " + (split ? fit(heading(VIEW.main, state.focus === "main", theme, left), left) + theme.fg("dim", " │ ") + fit(heading(VIEW.side, state.focus === "side", theme, right), right) : heading(VIEW[state.focus], true, theme, width - 1)), width));
		if (split) {
			const mainOffset = clamp(state.mainOffset, 0, Math.max(0, main.length - body));
			const sideOffset = clamp(state.sideOffset, 0, Math.max(0, side.length - body));
			for (let row = 0; row < body; row++) lines.push(fit(" " + fit(main[mainOffset + row] ?? "", left) + theme.fg("dim", " │ ") + fit(side[sideOffset + row] ?? "", right), width));
		} else {
			const focused = state.focus === "main" ? main : side;
			const offset = clamp(state.focus === "main" ? state.mainOffset : state.sideOffset, 0, Math.max(0, focused.length - body));
			for (let row = 0; row < body; row++) lines.push(fit(" " + (focused[offset + row] ?? ""), width));
		}
	}
	lines.push(fit(theme.fg("dim", FOOTER), width));
	return lines;
}

type ScreenHost = { terminal: { rows: number }; requestRender(): void };

export class UsageScreen implements Component {
	private state: UsageScreenState = { focus: "main", mainOffset: 0, sideOffset: 0 };
	private width = 0;
	private loading: Promise<void> | undefined;
	private closed = false;

	/**
	 * With `load`, the screen opens before any data exists and fetches it itself, so Esc can cancel a
	 * slow query (sources time out at 20s) and `r` re-queries without leaving the panel.
	 */
	constructor(private data: UsageScreenData | undefined, private theme: Theme, private done: () => void, private tui: ScreenHost,
		private load?: () => Promise<UsageScreenData>) {
		if (!data && load) this.reload();
	}

	render(width: number): string[] {
		this.width = width;
		this.clampOffsets();
		return renderUsageScreen(this.data, this.state, this.theme, width, this.tui.terminal.rows, this.loading !== undefined);
	}

	invalidate(): void {}

	/** Settles when the query in flight (started now or earlier) finishes; a result arriving after close is dropped. */
	reload(): Promise<void> {
		if (!this.load) return Promise.resolve();
		this.loading ??= this.load().then(data => {
			if (!this.closed) this.data = data;
		}, () => {}).finally(() => {
			this.loading = undefined;
			if (!this.closed) this.tui.requestRender();
		});
		this.tui.requestRender();
		return this.loading;
	}

	private close(): void {
		this.closed = true;
		this.done();
	}

	private clampOffsets(): void {
		if (!this.data) return;
		const { left, right, body } = geometry(this.width, this.tui.terminal.rows);
		const { main, side } = columns(this.data, this.theme, left, right);
		this.state.mainOffset = clamp(this.state.mainOffset, 0, Math.max(0, main.length - body));
		this.state.sideOffset = clamp(this.state.sideOffset, 0, Math.max(0, side.length - body));
	}

	private scroll(delta: number, focus = this.state.focus): void {
		if (focus === "side") this.state.sideOffset += delta;
		else this.state.mainOffset += delta;
		this.clampOffsets();
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): { handled: true } | undefined {
		if (event.type !== "wheel" || !this.data) return;
		const { split, left } = geometry(this.width, this.tui.terminal.rows);
		if (split && event.x > left && event.x < left + 4) return { handled: true };
		this.scroll(event.wheelDelta ?? 0, split ? (event.x >= left + 4 ? "side" : "main") : this.state.focus);
		return { handled: true };
	}

	handleInput(data: string): void {
		if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || matchesKey(data, Key.ctrl("c")) || data === "q") return this.close();
		if (!this.data) return;
		if (data === "r") void this.reload();
		else if (matchesKey(data, Key.tab)) {
			this.state.focus = this.state.focus === "main" ? "side" : "main";
			this.tui.requestRender();
		} else if (matchesKey(data, Key.up) || data === "k") this.scroll(-1);
		else if (matchesKey(data, Key.down) || data === "j") this.scroll(1);
		else if (matchesKey(data, Key.pageUp)) this.scroll(-Math.max(1, this.tui.terminal.rows - 4));
		else if (matchesKey(data, Key.pageDown)) this.scroll(Math.max(1, this.tui.terminal.rows - 4));
	}
}
