<div align="center">

# pi-subscription-usage

**在 [pi](https://pi.dev) 里，一个面板看完你所有 AI 订阅的额度。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · 中文

</div>

<!-- TODO：放一张 /ai-usage 面板截图或 GIF（只用演示数据） -->

运行 `/ai-usage`，全屏面板列出每个订阅还剩多少、什么时候重置：

| 来源 | 显示什么 |
|---|---|
| Cursor | 其他厂商模型与 Cursor 自有模型的月度用量、重置时间、超额按量付费开关 |
| ChatGPT Codex | pi 的 `openai-codex` 登录的 5 小时和 7 天窗口 |
| ChatGPT 订阅 | 独立 `codex login` 目录的同样窗口 |
| Claude Code | 5 小时、7 天和按模型的窗口，最多同时 8 个账号 |
| OpenRouter | 账户余额和当前 Key 的今日消费 |
| DeepSeek | 账户余额、赠送余额和充值余额 |

不发起模型请求，不切换模型，不登录也不退出。某个来源失败，只在它自己的卡片里显示错误。

## 安装

```bash
pi install git:github.com/zzhan111/pi-subscription-usage
```

然后 `/reload`（或重启 pi），运行 `/ai-usage`。

需要 pi 和 Node.js 22.19+。Cursor 需要先装 [`@offbynan/pi-cursor-provider`](https://www.npmjs.com/package/@offbynan/pi-cursor-provider) 并 `/login cursor`。

## 操作

| 按键 | 作用 |
|---|---|
| `Tab` | 在「1 额度与重置」和「2 套餐与余额」间切换（终端至少 76×12 时左右并排） |
| `↑` `↓` / `j` `k` / 滚轮 | 滚动 |
| `r` | 刷新（新数据到达前保留旧数据） |
| `Esc` / `q` / `Enter` | 关闭 |

已用 70% 时进度条变警告色，90% 变错误色，颜色跟随当前 pi 主题。

### 多个 Claude Code 账号

```bash
export CLAUDE_USAGE_ACCOUNTS='[
  {"id":"personal","label":"个人","credentialSource":{"kind":"native-file","directory":"~/.claude"}},
  {"id":"work","label":"工作","credentialSource":{"kind":"native-file","directory":"/path/to/claude-work"}}
]'
```

每个 `directory` 是已有 `.credentials.json` 的目录。两个来源其实是同一个 Claude 账号时，面板会提示，不会重复计算。

### 未登录

未登录的来源会提示登录方式：OAuth 来源用 `/login <provider>`；OpenRouter 和 DeepSeek 在 `~/.pi/agent/models.json` 的 `providers.<id>.apiKey` 填 Key。

## 怎么读你的数据

- Claude Code：从原生凭据文件读当前有效的 OAuth access token，调用 Anthropic 的用量接口；不刷新令牌、不调 CLI、不读 Cookie、不跟随重定向。
- ChatGPT Codex：通过 pi 官方认证接口读取；独立订阅目录经 `codex app-server` 的 stdio 查询。
- Claude Code 收集器的错误只显示固定文字，不输出原始响应、路径、账号 ID 或密钥。

完整行为说明见 [docs/ai-usage.zh-CN.md](docs/ai-usage.zh-CN.md)。

## 开发

```bash
npm test   # 离线检查：合成凭据、模拟响应，不访问真实账户
```

## 许可证

MIT
