import assert from "node:assert/strict";
import { deepseekMetrics, parseDeepseekBalance } from "../extensions/ai-usage/deepseek.ts";
import { openrouterView } from "../extensions/ai-usage/openrouter.ts";

export default function () {
	const cny = { currency: "CNY", total_balance: "0.00", granted_balance: "-1.50", topped_up_balance: "1.50" };
	const usd = { currency: "USD", total_balance: "15.00", granted_balance: "bad", topped_up_balance: "15" };
	const metrics = deepseekMetrics(parseDeepseekBalance({ is_available: false, balance_infos: [cny, usd] }));
	assert.deepEqual(metrics.slice(0, 6), [
		{ kind: "stat", label: "账户余额 (CNY)", value: "¥0.00", tone: "warning" },
		{ kind: "field", label: "赠送余额", value: "-¥1.50" },
		{ kind: "field", label: "充值余额", value: "¥1.50" },
		{ kind: "stat", label: "账户余额 (USD)", value: "$15.00", tone: "success" },
		{ kind: "field", label: "赠送余额", value: undefined },
		{ kind: "field", label: "充值余额", value: "$15.00" },
	]);
	assert.deepEqual(metrics.filter(m => m.kind === "note").map(m => m.tone), ["dim", "error"]);

	const invalid = [null, {}, { currency: "  " }, { currency: "\x1b[31m" }];
	assert.throws(() => parseDeepseekBalance({ is_available: true, balance_infos: invalid }), /响应格式已变化/);
	const single = parseDeepseekBalance({ is_available: true, balance_infos: [...invalid, { ...cny, total_balance: "-1.50" }] });
	assert.deepEqual(deepseekMetrics(single)[0], { kind: "stat", label: "账户余额", value: "-¥1.50", tone: "warning" });

	const router = openrouterView({ remaining: -0.0123, today: 1, date: "2026-01-01" });
	assert.deepEqual(router.metrics.slice(0, 2), [
		{ kind: "stat", label: "账户余额", value: "-$0.0123", tone: "warning" },
		{ kind: "field", label: "今日消费", value: "$1.0000" },
	]);
}
