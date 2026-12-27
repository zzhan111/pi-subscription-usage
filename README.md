<div align="center">

# pi-subscription-usage

**All your AI subscription quotas in one panel, inside [pi](https://pi.dev).**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English · [中文](README.zh-CN.md)

</div>

<!-- TODO: screenshot or GIF of the /ai-usage panel here (demo data only) -->

Run `/ai-usage` and a full-screen panel shows how much of each subscription you have left and when it resets:

| Source | What you see |
|---|---|
| Cursor | Monthly usage for other vendors' models and Cursor's own models, reset date, on-demand billing switch |
| ChatGPT Codex | 5-hour and 7-day windows of pi's `openai-codex` login |
| ChatGPT plan | The same windows for a separate `codex login` directory |
| Claude Code | 5-hour, 7-day and per-model windows, for up to 8 accounts at once |
| OpenRouter | Account balance and today's spend for the current key |
| DeepSeek | Account, granted and topped-up balance |

It never sends a model request, never changes your model, and never logs you in or out. One source failing only shows an error in that source's card.

## Install

```bash
pi install git:github.com/zzhan111/pi-subscription-usage
```

Then `/reload` (or restart pi) and run `/ai-usage`.

Requires pi and Node.js 22.19+. Cursor needs [`@offbynan/pi-cursor-provider`](https://www.npmjs.com/package/@offbynan/pi-cursor-provider) and a `/login cursor`.

## Use

| Key | Action |
|---|---|
| `Tab` | Switch between **1 Quotas & resets** and **2 Plans & balances** (side by side when the terminal is 76×12 or larger) |
| `↑` `↓` / `j` `k` / wheel | Scroll |
| `r` | Refresh (old data stays on screen until the new data arrives) |
| `Esc` / `q` / `Enter` | Close |

Bars turn to the theme's warning color at 70% used and to the error color at 90%.

### Several Claude Code accounts

```bash
export CLAUDE_USAGE_ACCOUNTS='[
  {"id":"personal","label":"Personal","credentialSource":{"kind":"native-file","directory":"~/.claude"}},
  {"id":"work","label":"Work","credentialSource":{"kind":"native-file","directory":"/path/to/claude-work"}}
]'
```

Each `directory` is an existing folder holding `.credentials.json`. If two entries turn out to be the same Claude account, the panel says so instead of counting it twice.

### Not logged in

Sources you haven't logged in to show how to log in: `/login <provider>` for OAuth sources, or `providers.<id>.apiKey` in `~/.pi/agent/models.json` for OpenRouter and DeepSeek.

## How it reads your data

- Claude Code: reads the current OAuth access token from the native credentials file and calls Anthropic's usage endpoint. No refresh, no CLI, no cookies, no redirects.
- ChatGPT Codex: uses pi's own auth API. The separate plan directory is queried through `codex app-server` over stdio.
- The Claude Code collector shows errors as fixed text and never prints raw responses, paths, account IDs or secrets.

Full behavior notes (Chinese): [docs/ai-usage.zh-CN.md](docs/ai-usage.zh-CN.md).

## Development

```bash
npm test   # offline checks: synthetic credentials and mocked responses, no real accounts
```

## License

MIT
