# AI 用量

运行 `/ai-usage`，立即打开标题为“AI 用量”的只读全屏用量面板，查询在面板内进行：查询中按 Esc 可取消，看完后按 r 重新查询。不发起模型请求，不改变当前模型。只有这一个用量命令，其他模式下提示到 Pi 交互界面运行。

## 面板内容

面板有两个视图：`1 额度与重置` 放额度卡片，`2 套餐与余额` 放余额、套餐、字段和说明。各视图内的来源顺序如下：

1. Cursor。其他模型与 Cursor 自有模型的月度额度、重置时间和超额付费开关。
2. ChatGPT Codex。Pi 的 `openai-codex` OAuth 账号的用量窗口和重置时间。
3. ChatGPT 订阅。独立 Codex 登录目录的用量窗口和重置时间，不把 Pi 的 `openai` 登录当作这个目录的账号。
4. Claude Code。按配置昵称分别显示原生文件来源的订阅用量窗口。
5. OpenRouter。账户余额和当前 API Key 的今日消费。
6. DeepSeek。账户余额、赠送余额和充值余额。

Cursor、ChatGPT Codex、ChatGPT 订阅和 Claude Code 的额度进度条使用当前 Pi 主题的语义颜色。已用比例低于 70% 时用 `success`，达到 70% 时用 `warning`，达到 90% 时用 `error`。正的账户余额用 `success`。缺失数值显示“未提供”，不当作零。

DeepSeek 只查询 `https://api.deepseek.com/user/balance`。该接口只提供账户余额，没有公开的用量接口；面板不会显示或推算 DeepSeek 消费金额。

来源细节见 [Cursor 接入与跨机器同步](cursor.md#查看用量)、[GPT 用量](gpt-usage.md)和 [OpenRouter 用量](openrouter-usage.md)。ChatGPT 的认证、账号同一性和 app-server 行为以 GPT 用量页为准。

## Claude Code 账号配置

`CLAUDE_USAGE_ACCOUNTS` 是最多八个账号描述符的 JSON 数组。以下配置仅为合成示例，不代表第二个目录已经存在：

```bash
export CLAUDE_USAGE_ACCOUNTS='[
	{"id":"personal","label":"个人","credentialSource":{"kind":"native-file","directory":"~/.claude"}},
	{"id":"work","label":"工作","credentialSource":{"kind":"native-file","directory":"/absolute/existing/claude-work"}}
]'
```

每个 `directory` 是已有 `.credentials.json` 所在目录，只接受绝对路径或 `~/` 前缀。显式目录不受两个全局 Claude 目录变量影响。扩展不扫描其他目录、不创建凭据目录、不复制凭据，也不支持 macOS 钥匙串或 Pi provider 凭据。

`id` 必须唯一，长度为 1 至 64 个 ASCII 字符，首字符是字母或数字，其余字符可以是字母、数字、下划线或连字符。`label` 去除首尾空白后必须唯一，长度为 1 至 24 个 Unicode 码点，不能包含终端控制序列或不可见控制字符。昵称是公开显示文字，不得放入秘密、邮箱、个人路径或 UUID。扩展不会从路径或服务端资料生成昵称。

描述符只接受 `id`、`label` 和 `credentialSource`。来源只接受 `kind` 和 `directory`，且 `kind` 必须为 `native-file`。未知字段、相对显式路径、重复 ID 或昵称、空字符串和无效 JSON 都产生固定配置错误，不回显配置内容，也不读取任何账号凭据。

未设置该变量时，扩展使用 ID `default` 和昵称 `默认`，按以下策略选择一个目录：

1. 已定义 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 时优先使用其非空值。其值为空时使用 `~/.claude`，不再检查 `CLAUDE_CONFIG_DIR`。
2. 否则使用非空的 `CLAUDE_CONFIG_DIR`。
3. 否则使用 `~/.claude`。

默认环境目录按当前工作目录解析相对路径，并作 NFC 规范化。这是本收集器的目录策略，不声明与原生客户端所有目录解析细节完全一致。显式设为 `[]` 则禁用 Claude 收集，不读取文件或发送 Claude 请求。每次手动刷新都会重读配置；在另一个 shell 中 `export` 不会改变已经运行的 Pi 环境。

### Claude Code 指标和失败状态

扩展只读当前有效的 OAuth access token，使用固定 Anthropic 主机的 `GET /api/oauth/usage`。多来源配置额外并行读取 `GET /api/oauth/profile` 来比较账号。请求不跟随重定向，不读取基址覆盖、Cookie 或 API Key，不调用 Claude CLI、Pi 运行时认证或刷新接口。它不登录、退出、切换账号或改写认证文件。此只读保证仅限 Claude 收集器，其他已有来源保持各自认证行为。

每个账号有独立的 12 秒总期限，覆盖凭据读取、响应头和响应体。凭据输入最多接受 1 MiB，每个响应最多接受 256 KiB。一个账号的缺失、过期、权限拒绝、网络故障、超时或格式错误不会移除其他账号。错误使用固定文字，不显示原始异常、响应体、路径、身份或秘密。HTTP 429 提示稍后重试，不自动重试或轮询。

面板显示服务端已用百分比及重置时间，包含 `five_hour`、`seven_day` 以及有效的 `seven_day_opus`、`seven_day_sonnet`、`seven_day_oauth_apps` 窗口。百分比已经是百分数，0 和超过 100 的值均保留。进度条只限制绘制宽度。百分比和时间分别验证，未知字段显示“未提供”；所有窗口都没有有效指标时显示不可用，而不是零。

成功结果包含观测时间。窗口相互重叠，不能相加，也不是 API 账单、代币限额或账户余额。`extra_usage`、金额、总量和未知服务端字段不参与显示。

来源不等于独立账号。多来源配置在内存中私下比较服务端账号 UUID，不输出 UUID 或哈希。同一账号的两份观察都保留，但后出现的来源提示它与哪个公开昵称相同，不能重复计算为独立账号。资料请求失败时仍保留成功的用量，并显示账号同一性未知。只有成功验证为不同账号，才证明这些来源在该次查询中属于不同服务端账号；这不推断组织计费池关系。

## 滚动与关闭

面板覆盖整个终端，聊天记录不出现在用量画面内。标题、栏名和底部操作提示固定显示。底部提示为 `[Tab] 切换视图   [↑/↓ 滚轮] 滚动   [r] 刷新   [Esc] 关闭`。

终端宽度至少 76 列且高度至少 12 行时两个视图并排显示。左栏按来源排列额度卡片。每张卡片第一层显示名称与已用百分比，第二层显示进度条，第三层显示重置时间，并在时间后给出剩余时长，如“约 22 天后”“约 5 小时后”，不足一分钟显示“即将重置”。右栏显示余额、其他字段、套餐和查询说明。较窄或较矮时一次只显示一个视图，`Tab` 在 `1 额度与重置` 与 `2 套餐与余额` 之间切换。

按 `Tab` 切换视图，使用 `↑`、`↓` 或 `k`、`j` 滚动当前视图。`PgUp`、`PgDn` 翻页。滚轮滚动指针所在栏，分隔线不响应滚轮。窄屏时滚轮滚动当前视图，两个视图各自记住滚动位置。按 `Esc`、`Enter` 或 `q` 关闭。

## 未登录与查询失败

未登录的来源显示“未登录”和登录方式，不自动打开登录，也不弹出 API Key 输入框。

- OAuth 来源提示 `/login <provider>`，如 `/login cursor`、`/login openai-codex`。
- API Key 来源提示在 `~/.pi/agent/models.json` 的 `providers.<id>.apiKey` 填入 Key。OpenRouter 对应 `providers.openrouter.apiKey`，DeepSeek 对应 `providers.deepseek.apiKey`，也可执行对应的 `/login <provider>`。
- ChatGPT 订阅使用独立 Codex 登录目录，提示 `CODEX_HOME=<目录> codex login`。默认目录为 `~/.codex-openai`，详见 [Codex 登录目录](gpt-usage.md#codex-登录目录)。

`models.json` 的字段结构如下，不要把真实 Key 提交到仓库：

```json
{
	"providers": {
		"openrouter": { "apiKey": "<OpenRouter API Key>" },
		"deepseek": { "apiKey": "<DeepSeek API Key>" }
	}
}
```

各来源独立查询。某个来源失败时，只在它的分节显示错误，其他来源照常显示。权限拒绝、网络失败和格式变化不会变成零用量。GPT 的两个账号来源和每个 Claude Code 来源也各自隔离失败。关闭只立即收起面板并丢弃晚到结果，不承诺取消所有来源的网络请求。刷新期间保留旧数据，重复刷新会合并。

## 验证

命令入口在 `extensions/ai-usage/index.ts`，各来源逻辑在同目录的 `cursor.ts`、`gpt.ts`、`claude.ts`、`openrouter.ts` 和 `deepseek.ts`。修改扩展后先 `/reload`。

以下检查只用合成凭据和模拟响应，不访问真实账户：

```bash
npm test
npm test
npm test
```

真实 TUI 的离线检查运行 `python3 test/check-gpt-usage-tui.py`。将实际 Pi 可执行文件所在目录放在 PATH 首位，不使用会更新全局安装的启动包装器。编译版和 npm 版需要分别运行，npm 版 PATH 中还需保留 Node。

脚本验证全屏覆盖、窄屏、Tab、键盘、滚轮、刷新归属、失败隔离和身份警告。`--artifacts /tmp/ai-usage-frames` 保存合成画面。`--demo` 在命名场景中附着到脚本拥有的独立 tmux 会话，画面昵称标为“合成”。每次按 `Ctrl-b d` 脱离后继续下一场景。默认无 `--demo` 时无需人工输入：

```bash
python3 test/check-gpt-usage-tui.py --demo --artifacts /tmp/ai-usage-frames
```

合成检查不证明存在两个真实账号，也不是人工视觉验收。真实只读验证需使用仅注册 Claude 收集器和现有面板的临时扩展，不能用完整来源注册表替代；已有其他来源可能刷新自己的认证。第二个真实账号必须由所有者提供已有登录目录，并由成功的资料响应证明不同账号。历史单账号探测、当前实现的真实查询、合成结果和用户亲自确认分别记录。
