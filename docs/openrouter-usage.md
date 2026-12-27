# OpenRouter 用量

执行 `/reload` 后运行 `/ai-usage`，在全屏用量面板右栏的 OpenRouter 分节查看余额和今日消费。操作和其他来源见 [AI 用量](ai-usage.md)。终端宽度不足 76 列或高度不足 12 行时一次只显示一个视图，用 `Tab` 在额度与套餐余额之间切换，方向键滚动当前视图，滚轮滚动指针所在栏。查询逻辑在 `extensions/ai-usage/openrouter.ts`，命令入口在 `extensions/ai-usage/index.ts`。

- **账户剩余金额**：`GET https://openrouter.ai/api/v1/credits` 的 `total_credits - total_usage`，不是 Key 剩余预算。
- **今日 Key 消费**：`GET https://openrouter.ai/api/v1/key` 的 `usage_daily`，美元，当前 UTC 日 00:00 起，仅当前 Key 的 OpenRouter credit 消费；不含外部 BYOK 推理费用，不是全账户所有 Key 的合计。
- 复用 Pi 的 OpenRouter 凭据，包括环境变量。无凭据时显示“未登录”，并提示配置 `~/.pi/agent/models.json` 的 `providers.openrouter.apiKey` 或执行 `/login openrouter`。
- HTTP 401 显示 Key 无效或已过期，HTTP 403 明确提示权限不足。命令不输入、保存或替换凭据，也不把失败伪装为零余额。
- 请使用普通推理 API Key；Management Key 不适合“当前推理 Key 今日消费”。

## 权限核实

[Credits 文档](https://openrouter.ai/docs/api/api-reference/credits/get-credits) 当前标注需要 Management Key，但本机现有普通 Key 实测 `/key` 和 `/credits` 均返回 HTTP 200，`/analytics/meta` 返回 HTTP 403。扩展以实际 API 响应为准，不宣称所有普通 Key 都可查账户余额；若余额接口拒绝访问，提示权限问题，不自动更换为 Management Key。

## 验证

```sh
printf '' | pi --offline -ne -ns -np --mode rpc --no-session -e ./test/check-openrouter-usage.ts
```

测试使用隔离临时凭据和模拟响应，覆盖已有登录、未登录提示、无效或过期 Key、权限不足、Management Key 拒绝、缺失字段、网络错误及窄终端渲染。不调用推理模型。
