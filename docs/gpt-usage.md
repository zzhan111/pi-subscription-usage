# GPT 用量

运行 `/ai-usage`，在全屏用量面板左栏按来源显示 OpenAI 订阅额度卡片。面板操作和其他来源见 [AI 用量](ai-usage.md)。不发起模型请求，不改变当前模型，也不会自动打开登录。

## 账号来源

来源是静态表 `SOURCES`（`extensions/ai-usage/gpt.ts`），各来源独立查询，一个失败不影响其他来源。扩展不另存凭据。Pi 凭据通过官方接口读取，Codex 登录目录的 `auth.json` 只检查是否存在，不读取内容。

| 来源 | 凭据位置 | 查询方式 | 面板显示 |
|---|---|---|---|
| `openai-codex`（`kind: "codex"`） | Pi 的 `auth.json`，`/login openai-codex` 的 ChatGPT Plus/Pro（Codex）OAuth | `chatgpt.com/backend-api/wham/usage`，令牌刷新只走 Pi 官方的 `ctx.modelRegistry.getProviderAuth` | 5 小时与 7 天窗口的已用比例、重置时间，达到上限时提示 |
| “Codex 登录（目录）”（`kind: "codexHome"`，内部 provider id 为 `openai`） | 独立 `CODEX_HOME` 目录里 `codex login` 的 ChatGPT 登录 | 启动 `codex -s read-only -a on-request app-server`，经 stdio JSON-RPC 调 `account/rateLimits/read` | 同上；套餐名取自 codex 的响应 |
| 任一 `codex` 来源 | API key（存储、`OPENAI_API_KEY` 或运行时） | 不查询 | 不支持查询：API key 不含订阅用量，也不当作 Codex OAuth |
| 任一 `codex` 来源 | 无 | 不查询 | 未登录，提示执行 `/login <provider>` |

### Codex 登录目录

默认目录是 `~/.codex-openai`，用环境变量 `GPT_USAGE_OPENAI_CODEX_HOME` 覆盖（支持开头的 `~/`）。面板里的标签是“Codex 登录（目录路径）”，不声称与 Pi 的 `openai` 登录是同一账号。

登录步骤（codex 要求目录先存在）：

```bash
mkdir -p ~/.codex-openai && CODEX_HOME=~/.codex-openai codex login
```

查询流程：目录下没有 `auth.json` 就直接显示“未登录”，不启动 codex、不创建目录。否则以 `CODEX_HOME=<目录>` 启动 `codex app-server`，依次发 `initialize`、`initialized` 通知、`account/read`、`account/rateLimits/read`。`account/read` 可以失败（真实环境会返回错误），只要 `rateLimits` 成功就照常显示；它只用来提前识别“未登录”和“非 ChatGPT 登录（如 API key）”。凭据与刷新都由 codex 自己处理，扩展不读 `auth.json`。

子进程有 15 秒超时，独占进程组，结束、超时或取消时整组终止。stderr 丢弃，stdout 里的非 JSON 行和服务端通知被忽略。每种失败都有各自的原因，从不显示 0：

| 情况 | 面板显示 |
|---|---|
| 目录或 `auth.json` 不存在 | 未登录，附 `CODEX_HOME=… codex login` |
| `codex` 不在 PATH | 未找到 codex 命令，提示安装 |
| 启动失败、超时、意外退出（含退出码） | 各自的原因，未取得用量 |
| RPC 返回错误 | “codex app-server 返回错误”及清洗后的原因（邮箱与 ID 被替换） |
| 响应结构变化 | “codex app-server 响应格式已变化” |

### 账号同一性与限制

- 同一性只比较 `account/rateLimits/read` 返回的 `accountId` 与 `openai-codex` 令牌里的账号 id 的 SHA-256 哈希，任何 id 都不显示。哈希相等才显示“与 X 为同一 ChatGPT 账号，额度共享，勿重复计算”。
- 任一方没有 id 时无法确认，这种情况只在内部记录（`maybeSameAsEarlier`），面板不显示推测。
- 实测 `~/.codex-openai` 登录的账号与 `openai-codex` 不是同一账号，所以两组额度卡片分别显示，没有“额度共享”提示。各账号的用量从不相加。
- 无法确认 Codex 登录目录与 Pi 的 `openai`（ChatGPT 订阅）登录是不是同一账号：`openai` 令牌里没有可比对的账号信息，Pi 的这个令牌也没有只读用量接口。若 Pi 已有 `openai` 登录而目录未登录，面板会提示改用 `codex login`，并给出 https://chatgpt.com/settings/usage。
- `codex` 的 JSON-RPC 接口属于 codex CLI，版本升级后字段可能变化，届时显示“响应格式已变化”。

### 新增账号来源

多账号是一份静态来源表 `SOURCES`（`extensions/ai-usage/gpt.ts`），每行对应一个 provider id，顺序即面板顺序。接入第二个 Codex 账号：

1. 由另一个扩展用 `pi.registerProvider` 注册一个新的 provider id（如 `openai-codex-work`），其 OAuth 流程与 `openai-codex` 相同。
2. 执行 `/login openai-codex-work`，凭据由 Pi 存进 `auth.json`。
3. 在 `SOURCES` 里加一行 `{ provider: "openai-codex-work", label: "工作 Codex", kind: "codex" }`，然后 `/reload`。

限制：

- Pi 每个 provider id 只存一份凭据，同一个 id 不能登录两个账号。
- 本扩展不提供账号管理，也不另存凭据；第 1 步的 provider 扩展不在本仓库内。
- `kind: "codex"` 按 `wham/usage` 查询，`kind: "codexHome"` 经 `codex app-server` 查询。其他协议需要改代码。
- 多账号路径只用合成的 `openai-codex-work` 做过离线验证，没有真实的第二账号。

## 失败与隐私

各账号独立查询，一个失败不影响其他账号显示。401/403 显示为“无权限查询用量，不代表用量为 0”；刷新失败、网络超时、其他 HTTP 状态和响应格式变化都会明确报错，缺失的数值显示“未提供”。

Pi 的 `openai` 订阅 OAuth 不会被刷新或查询，只用来提示“Pi 已有登录凭据”。

Codex 用量来自 `chatgpt.com/backend-api/wham/usage`。这是网页内部接口，字段变化时会显示“响应格式已变化”。`rate_limit` 缺失或为 `null` 都显示“接口未返回用量窗口”，只有类型不对才算格式变化。面板只显示套餐名、用量窗口和重置时间；令牌、账号 id、邮箱和接口原文不会进入面板、通知、日志或会话。

套餐名等上游字符串经共享的 `plainText()` 清洗：去掉完整的 ANSI（CSI/OSC 等）转义序列、控制字符以及双向、零宽等格式字符，保留中文，最多 40 字。Cursor 的会员类型用同一函数。

## 合并面板与验证

合并命令在 `extensions/ai-usage/index.ts`，渲染层在 `extensions/usage-panel/panel.ts`。`usage-panel` 目录没有 `index.ts`，Pi 不会把它当扩展加载。卡片显示窗口名称、百分比、进度条和重置日期时间，时间后附剩余时长。套餐和查询说明显示在右栏，窄屏用 `Tab` 在额度与套餐余额之间切换。

命令只在 TUI 中弹出面板，其他模式只提示到交互界面运行。

修改扩展后先 `/reload`。以下检查都只用合成凭据、桩 fetch 和假 `codex app-server`，不读本机 `auth.json` 与 `~/.codex-openai`，不访问网络：

```bash
printf '' | pi --offline -ne -ns -np --mode rpc --no-session -e ./test/check-gpt-usage.ts 2>&1 | grep 'PASS: GPT usage'
python3 test/check-gpt-usage-tui.py
```

`test/check-gpt-usage-tui.py` 在隔离的 tmux 和临时 `PI_CODING_AGENT_DIR` 中以默认全屏模式启动真实 Pi，验证整个终端内没有聊天记录、GPT 额度位于左栏、OpenRouter 和 DeepSeek 余额位于右栏、固定底部提示、主题颜色、套餐名清洗、窄屏合并、Tab 焦点切换、短终端键盘和 SGR 滚轮滚动、Esc/q/Enter 关闭、403/503、各来源未登录提示、codex 缺失、app-server 退出、`account/read` 报错但用量成功，以及两个来源互不影响。加 `--artifacts /tmp/ai-usage-frames` 可保存合成画面供复查；画面不要存进仓库。不要用真实账号截取画面提交，里面会有套餐名和用量。
