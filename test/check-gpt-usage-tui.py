#!/usr/bin/env python3
"""Offline, isolated Pi/tmux check for the merged /ai-usage panel: python3 docs/check-gpt-usage-tui.py.

Synthetic credentials, a fetch fixture and a fake `codex app-server` only; never reads the user's auth.json, ~/.codex-openai or touches the network.
Use --artifacts DIR to save synthetic merged-panel frames. Use --demo to watch named synthetic scenarios."""
import argparse, base64, json, os, re, shlex, shutil, subprocess, tempfile, time, unicodedata
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--artifacts", type=Path, help="Save synthetic TUI frames for visual review")
parser.add_argument("--demo", action="store_true", help="Attach to each named synthetic scenario; detach with Ctrl-b d to continue")
options = parser.parse_args()
repo = Path(__file__).resolve().parents[1]
ANSI = re.compile(r"\x1b\[[0-9;:]*[A-Za-z]|\x1b\][^\x07]*\x07")
FOOTER = "[Tab] 切换视图   [↑/↓ 滚轮] 滚动   [r] 刷新   [Esc] 关闭"
EDITOR = "gpt-5.5"

def width(line):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 0 if unicodedata.combining(c) else 1 for c in ANSI.sub("", line))

def b64(obj):
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")

FIXTURE = r'''
import { readFileSync } from "node:fs";
import { join } from "node:path";
export default function () {
  const dir = process.env.PI_CODING_AGENT_DIR!;
  // Launchers such as mise can rewrite PATH before loading extensions. Restore child-process
  // isolation here so gpt.ts spawns only our fake codex (or ENOENT in the missing scenario).
  process.env.PATH = `${join(dir, "bin")}:/usr/bin:/bin`;
  const now = Date.now();
  globalThis.fetch = (async (url: string, options: RequestInit) => {
    const scenario = readFileSync(join(dir, "scenario"), "utf8").trim();
    if (["https://api.anthropic.com/api/oauth/usage", "https://api.anthropic.com/api/oauth/profile"].includes(String(url))) {
      const auth = new Headers(options.headers).get("Authorization");
      if (!["Bearer synthetic-claude-a", "Bearer synthetic-claude-b"].includes(auth!)) throw new Error("synthetic source required");
      if (options.redirect !== "error" || options.method !== "GET") throw new Error("fixed GET required");
      const a = auth === "Bearer synthetic-claude-a";
      const mode = readFileSync(join(dir, "claude-scenario"), "utf8").trim();
      if (String(url).endsWith("profile")) return !a && mode === "unknown" ? new Response("BODY-CANARY", { status: 503 }) : Response.json({ account: { uuid: a || mode === "duplicate" ? "11111111-1111-4111-8111-111111111111" : "22222222-2222-4222-8222-222222222222" } });
      if (!a && mode === "denied") return new Response("BODY-CANARY", { status: 403 });
      return Response.json({ five_hour: { utilization: (a ? 96 : 35) + (mode === "refresh" ? 1 : 0), resets_at: new Date(now + 7200000).toISOString() }, seven_day: { utilization: a ? 34 : 12 } });
    }
    if (String(url) === "https://cursor.com/api/usage-summary") return Response.json({ membershipType: "pro", billingCycleEnd: new Date(now + 20 * 86400000).toISOString(), individualUsage: { plan: { autoPercentUsed: 0, apiPercentUsed: 78.9333 }, onDemand: { enabled: false } } });
    if (String(url) === "https://openrouter.ai/api/v1/key") return Response.json({ data: { usage_daily: 1.2345 } });
    if (String(url) === "https://openrouter.ai/api/v1/credits") return Response.json({ data: { total_credits: 100, total_usage: 12.5 } });
    if (String(url) === "https://api.deepseek.com/user/balance") return Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42.50", granted_balance: "2.50", topped_up_balance: "40.00" }] });
    if (String(url) !== "https://chatgpt.com/backend-api/wham/usage") throw new Error("unexpected request");
    if (scenario !== "ok") return new Response("upstream sk-SECRET", { status: Number(scenario) });
    return Response.json({ email: "secret@example.invalid", account_id: "acct-SECRET", plan_type: "团队版\u001b[31m\u202e\u200b专业", rate_limit: { limit_reached: true,
      primary_window: { used_percent: 93.5, limit_window_seconds: 18000, reset_at: Math.floor((now + 7200000) / 1000) },
      secondary_window: { used_percent: 41, limit_window_seconds: 604800, reset_at: Math.floor((now + 400000000) / 1000) } } });
  }) as typeof fetch;
}
'''

FAKE_CODEX = r"""#!/bin/sh
echo $$ > "$CODEX_HOME/pid"
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) m=initialize ;;
    *'"method":"account/read"'*) m=account-read ;;
    *'"method":"account/rateLimits/read"'*) m=rate-limits ;;
    *) continue ;;
  esac
  [ -f "$CODEX_HOME/exit-at-$m" ] && exit 3
  id=${line#*\"id\":}; id=${id%%,*}
  echo 'codex log line that is not JSON'
  printf '{"id":%s,%s\n' "$id" "$(cat "$CODEX_HOME/$m.json")"
done
"""

def rpc(value):
    return json.dumps(value)[1:]

with tempfile.TemporaryDirectory(prefix="pi-gpt-usage-tui-") as tmp:
    root = Path(tmp)
    sock = str(root / "tmux.sock")
    hour = 3600_000
    now = int(time.time() * 1000)
    codex = {"type": "oauth", "access": f"h.{b64({'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-SECRET'}})}.s", "refresh": "r", "expires": now + hour, "accountId": "x"}
    chatgpt = {"type": "oauth", "access": f"h.{b64({'sub': 'x'})}.s", "refresh": "r", "expires": now + hour, "clientId": "c", "scopes": []}
    cursor = {"type": "oauth", "access": f"h.{b64({'sub': 'google-oauth2|user_TEST123'})}.s", "refresh": "r", "expires": now + hour}
    (root / "fixture.ts").write_text(FIXTURE)
    claude_accounts = []
    for account_id in ["a", "b"]:
        home = root / f"claude-{account_id}"
        home.mkdir()
        (home / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {"accessToken": f"synthetic-claude-{account_id}", "refreshToken": "REFRESH-CANARY", "expiresAt": now + hour, "scopes": ["user:profile"]}}))
        claude_accounts.append({"id": account_id, "label": f"合成{account_id.upper()}", "credentialSource": {"kind": "native-file", "directory": str(home)}})
    claude_before = [(Path(a["credentialSource"]["directory"]) / ".credentials.json").read_bytes() for a in claude_accounts]

    fake_bin = root / "bin"
    codex_home = root / "codex-openai"
    fake_bin.mkdir()
    (fake_bin / "codex").write_text(FAKE_CODEX)
    (fake_bin / "codex").chmod(0o755)

    def setup(auth, scenario="ok", home="ok", claude="ok"):
        """home: ok | account-error | exit | unconfigured | missing (codex not on PATH)."""
        if auth:
            auth = {**auth, "openrouter": {"type": "api_key", "key": "sk-SYNTHETIC"}, "deepseek": {"type": "api_key", "key": "sk-SYNTHETIC"}}
        for name, content in [("auth.json", json.dumps(auth)), ("scenario", scenario), ("claude-scenario", claude)]:
            (root / f"{name}.tmp").write_text(content)
            os.replace(root / f"{name}.tmp", root / name)
        shutil.rmtree(codex_home, ignore_errors=True)
        codex_home.mkdir()
        if home != "unconfigured": (codex_home / "auth.json").write_text("{}")
        window = lambda used, mins, secs: {"usedPercent": used, "windowDurationMins": mins, "resetsAt": int(time.time()) + secs}
        (codex_home / "initialize.json").write_text(rpc({"result": {"userAgent": "fake"}}))
        (codex_home / "account-read.json").write_text(rpc({"error": {"code": -32600, "message": "account read failed for secret@example.invalid"}}
            if home == "account-error" else {"result": {"account": {"type": "chatgpt", "email": "secret@example.invalid", "planType": "pro"}}}))
        (codex_home / "rate-limits.json").write_text(rpc({"result": {"accountId": "acct-SECRET-C", "rateLimits": {
            "planType": "专业\u001b[31m\u202e\u200b版", "rateLimitReachedType": None,
            "primary": window(25, 300, 3 * 3600), "secondary": window(64, 10080, 5 * 86400)}}}))
        if home == "exit": (codex_home / "exit-at-rate-limits").write_text("")
        if home == "missing": (fake_bin / "codex").unlink(missing_ok=True)
        elif not (fake_bin / "codex").exists(): (fake_bin / "codex").write_text(FAKE_CODEX); (fake_bin / "codex").chmod(0o755)

    def flat(text):
        if " │ " in text:
            text = "\n".join(columns(text))
        return re.sub(r"[\s│╭╰╮╯─]+", "", text)

    def tmux(*args):
        return subprocess.check_output(["tmux", "-S", sock, *args], text=True)

    def screen(escapes=False):
        return tmux("capture-pane", "-p", "-N", *(["-e"] if escapes else []), "-t", "main")

    def columns(text):
        pairs = [line.split(" │ ", 1) for line in text.splitlines()[1:-1] if " │ " in line]
        assert pairs, f"expected two-column divider\n{text}"
        return tuple("\n".join(pair[i] for pair in pairs) for i in (0, 1))

    def assert_frame(cols, rows):
        lines = settle().splitlines()
        assert len(lines) == rows, f"overlay fills exactly {rows} terminal rows"
        assert "AI 用量" in lines[0], lines[0]
        if cols >= 76:
            assert lines[-1].rstrip() == FOOTER, "footer remains at bottom"
            if rows >= 12:
                expected = {76: 47, 100: 62, 120: 74}[cols]
                assert all(" │ " in line and width(line.split(" │ ", 1)[0]) == expected for line in lines[1:-1]), "divider keeps the quota column proportion"
        assert "[Extensions]" not in "\n".join(lines), "transcript must not leak into overlay"
        check_widths(cols, "fullscreen frame")

    def wait_for(value, present=True, timeout=30):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            capture = screen()
            found = value in capture or flat(value) in flat(capture)
            if found == present: return capture
            time.sleep(.1)
        raise AssertionError(f"Expected {value!r} present={present}\n{capture}")

    def settle():
        last = screen()
        for _ in range(30):
            time.sleep(.1)
            current = screen()
            if current == last: return current
            last = current
        return last

    def settle_to(accept, timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            frame = settle()
            if accept(frame) or time.monotonic() > deadline: return frame

    terminal = {"size": (120, 100)}

    def save(name):
        if options.artifacts:
            options.artifacts.mkdir(parents=True, exist_ok=True)
            (options.artifacts / f"{name}.txt").write_text(settle())
        if options.demo and name != "failure":
            print(f"SYNTHETIC scenario {name}. Detach with Ctrl-b d to continue.", flush=True)
            subprocess.run(["tmux", "-S", sock, "attach-session", "-t", "main"], check=True)
            resize(*terminal["size"])

    def check_widths(cols, label):
        for line in settle_to(lambda f: all(width(line) <= cols for line in f.splitlines())).splitlines():
            assert width(line) <= cols, f"{label}: line wider than {cols}: {line!r}"

    def resize(cols, rows=100):
        terminal["size"] = (cols, rows)
        tmux("resize-window", "-t", "main", "-x", str(cols), "-y", str(rows))
        time.sleep(.5)

    def run(command, marker):
        tmux("send-keys", "-t", "main", "-l", command)
        wait_for(command)
        settle()
        tmux("send-keys", "-t", "main", "Enter")
        return wait_for(marker)

    def close(key, marker):
        tmux("send-keys", "-t", "main", key)
        wait_for(EDITOR)
        wait_for(marker, present=False)

    setup({"openai-codex": codex, "openai": chatgpt, "cursor": cursor})
    # The npm build of pi is a node script, so node must stay on PATH; the compiled binary does not need it.
    command = ["env", "-u", "CLAUDE_CONFIG_DIR", "-u", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "-u", "CLAUDE_CODE_OAUTH_TOKEN", "-u", "ANTHROPIC_AUTH_TOKEN", "-u", "ANTHROPIC_API_KEY", "-u", "OPENAI_API_KEY", "-u", "OPENROUTER_API_KEY", "-u", "DEEPSEEK_API_KEY", f"PI_CODING_AGENT_DIR={tmp}", f"CLAUDE_USAGE_ACCOUNTS={json.dumps(claude_accounts)}", "PI_TELEMETRY=0", f"PATH={fake_bin}:{os.path.dirname(shutil.which('node') or '/usr/bin/node')}:/usr/bin:/bin",
               f"GPT_USAGE_OPENAI_CODEX_HOME={codex_home}", shutil.which("pi"), "--offline", "--no-session", "--model", "openai/gpt-5.5",
               "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-approve",
               "-e", str(repo / "extensions/ai-usage/index.ts"),
               "-e", str(root / "fixture.ts")]
    tmux("new-session", "-d", "-s", "main", "-x", "120", "-y", "100", "-c", tmp, shlex.join(command))
    try:
        wait_for("[Extensions]")
        results = []

        text = run("/ai-usage", FOOTER)
        assert (codex_home / "pid").exists(), "the isolated fake codex app-server must be invoked"
        for item in ["AI 用量", "ChatGPT Codex", "团队版专业", "5 小时窗口", "93.5%", "7 天窗口", "41.0%",
                     "已达到用量上限", "ChatGPT 订阅", "Codex 登录", "25.0%", "64.0%",
                     FOOTER, "超额付费", "Cursor", "pro", "OpenRouter", "DeepSeek"]:
            assert item in text, f"missing {item!r}\n{text}"
        left, right = columns(text)
        for marker in ["Cursor", "ChatGPT Codex", "ChatGPT 订阅", "93.5%", "25.0%"]:
            assert marker in left, f"quota card missing from left column: {marker!r}\n{text}"
        for marker in ["OpenRouter", "$87.5000", "$1.2345", "DeepSeek", "¥42.50", "¥2.50", "¥40.00"]:
            assert marker in right, f"balance missing from right column: {marker!r}\n{text}"
        assert_frame(120, 100)
        assert "[Extensions]" not in text and "/ai-usage" not in text, text
        assert "专业版" in text, text
        for leaked in ["SECRET", "secret@", "[31m", "可能与", "本地无法确认", "没有只读用量接口", "额度共享", "同一", "ChatGPT 订阅 · openai", "返回错误"]: assert leaked not in text, text
        raw = screen(escapes=True)
        assert "\x1b[" in raw, "themed ANSI colors are rendered"
        assert "团队版专业" in raw and "\u202e" not in raw and "\u200b" not in raw, "plan text cannot inject escapes or format characters"
        assert re.search(r"重置 \d{4}/\d{1,2}/\d{1,2} [\d:]+（约 \d+ (天|小时|分钟)后）|重置 [\d/: ]+（即将重置）", text), "reset line carries the remaining time"
        assert not (root / "usage-history.json").exists(), "the panel writes no sampling history"
        for marker in ["Claude Code · 合成A", "Claude Code · 合成B", "96.0%", "35.0%", "服务端已用比例"]:
            assert flat(marker) in flat(text), f"synthetic Claude content missing: {marker}"
        for canary in ["synthetic-claude", "REFRESH-CANARY", "BODY-CANARY", "11111111-1111", "22222222-2222"]:
            assert canary not in text, "private synthetic value must not reach the panel"
        save("ai-120")
        for mode, marker in [("refresh", "97.0%"), ("denied", "Claude Code 无权限查询用量（HTTP 403）"), ("duplicate", "同一 Claude Code 账号"), ("unknown", "未能验证账号同一性"), ("ok", "35.0%")]:
            (root / "claude-scenario").write_text(mode)
            tmux("send-keys", "-t", "main", "r")
            if mode == "ok": wait_for("未能验证账号同一性", present=False)
            text = wait_for(marker)
            assert "Claude Code · 合成A" in text and "Claude Code · 合成B" in text, "labels remain attached across refresh"
            if mode == "refresh": assert "36.0%" in text
            if mode == "denied": assert "96.0%" in text and "35.0%" not in text and "25.0%" in text
            if mode == "unknown": assert "96.0%" in text and "35.0%" in text
            assert "BODY-CANARY" not in text
            save(f"claude-{mode}")
        results.append("synthetic Claude pair, refresh attribution, denied peer isolation, duplicate and unknown identity")
        check_widths(120, "ai 120")
        results.append("open/content/sanitized plan/ANSI/two columns@120")
        for cols in [75, 40, 24, 18, 12]:
            resize(cols)
            wait_for("AI")
            check_widths(cols, f"ai {cols}")
            assert not any(" │ " in line for line in screen().splitlines()), "narrow layout collapses to one column"
            assert_frame(cols, 100)
            save(f"ai-{cols}")
        resize(60)
        wait_for("AI 用量")
        narrow_main = settle_to(lambda f: "▸ 1 额度与重置" in f)
        assert "▸ 1 额度与重置" in narrow_main and "套餐与余额" not in narrow_main, narrow_main
        tmux("send-keys", "-t", "main", "Tab")
        narrow_side = settle_to(lambda f: "▸ 2 套餐与余额" in f)
        assert "▸ 2 套餐与余额" in narrow_side and "5 小时窗口" not in narrow_side, narrow_side
        assert "$87.5000" in narrow_side and "¥42.50" in narrow_side, narrow_side
        assert_frame(60, 100)
        save("ai-narrow-side")
        tmux("send-keys", "-t", "main", "Tab")
        assert settle_to(lambda f: f == narrow_main) == narrow_main, "Tab returns to the quota column"
        results.append("narrow widths 75/40/24/18/12 collapse to one column; Tab swaps the single visible column")
        resize(76, 12)
        wait_for("AI 用量")
        columns(settle())
        assert_frame(76, 12)
        save("ai-boundary-76x12")
        resize(76, 11)
        wait_for("AI 用量")
        assert " │ " not in settle(), "short layout collapses below 12 rows"
        assert_frame(76, 11)
        resize(120)
        close("Escape", FOOTER)
        run("/ai-usage", FOOTER); close("q", FOOTER)
        run("/ai-usage", FOOTER)
        text = settle()
        assert "趋势需" not in text and not re.search("[▁▂▃▄▅▆▇]", text), "no sampling trend is rendered"
        close("Enter", FOOTER)
        results.append("close via Esc/q/Enter; reset remaining time; no sampling history")

        for scenario, marker in [("403", "无权限查询用量（HTTP 403），不代表用量为 0"), ("503", "用量查询失败（HTTP 503）")]:
            setup({"openai-codex": codex, "openai": chatgpt, "cursor": cursor}, scenario)
            text = run("/ai-usage", marker)
            assert "93.5%" not in text and "25.0%" in text and "SECRET" not in text, text
            save(f"gpt-{scenario}")
            close("Escape", FOOTER)
        results.append("403 denied not zero; 503 keeps the Codex login row")

        for home, markers, absent in [
            ("unconfigured", ["未登录：该目录下没有 Codex 登录", "Pi 已有 openai 登录凭据（未验证有效性）", "codex login"], ["25.0%"]),
            ("missing", ["未找到 codex 命令（不在 PATH 中），无法查询", "安装 Codex CLI"], ["25.0%", "0.0%"]),
            ("exit", ["codex app-server 意外退出，未取得用量（退出码 3）"], ["25.0%", "0.0%"]),
        ]:
            setup({"openai-codex": codex, "openai": chatgpt, "cursor": cursor}, home=home)
            text = run("/ai-usage", FOOTER)
            for marker in markers: assert flat(marker) in flat(text), f"{home}: missing {marker!r}\n{text}"
            for item in ["93.5%", "ChatGPT Codex"]: assert item in text, f"{home}: openai-codex row survives\n{text}"
            subscription = columns(text)[0].split("ChatGPT Codex", 1)[1]
            for item in absent: assert item not in subscription, f"{home}: unexpected {item!r}\n{text}"
            assert "SECRET" not in text and "额度共享" not in text, text
            save(f"gpt-home-{home}")
            if home == "unconfigured":
                assert flat(f"CODEX_HOME={codex_home} codex login") in flat(text), text
                resize(24); wait_for("AI"); check_widths(24, "unconfigured 24"); resize(120)
            close("Escape", FOOTER)
        results.append("directory not logged in / codex missing / app-server exit; openai-codex row independent")

        setup({"openai-codex": codex, "openai": chatgpt, "cursor": cursor}, home="account-error")
        text = run("/ai-usage", FOOTER)
        assert "25.0%" in text and "93.5%" in text and "返回错误" not in text and "secret@" not in text, text
        save("gpt-account-read-error")
        close("Escape", FOOTER)
        results.append("account/read error tolerated; both account cards remain independent")

        setup({"openai": chatgpt, "cursor": cursor})
        text = run("/ai-usage", "执行 /login openai-codex 后重试")
        assert "Select OpenAI Codex login method" not in text and "可能与" not in text and "25.0%" in text, text
        save("gpt-missing")
        close("Escape", FOOTER)
        results.append("missing credential hint without login; Codex login row independent")

        text = run("/ai-usage", "超额付费")
        for item in ["Cursor", "pro", "其他模型", "78.9%", "重置"]:
            assert item in text, f"missing {item!r}\n{text}"
        save("ai-cursor-120")
        resize(16); wait_for("AI"); check_widths(16, "cursor 16"); resize(120)
        close("Escape", FOOTER)
        results.append("Cursor section + width 16 + Esc")

        setup({}, home="unconfigured")
        text = run("/ai-usage", FOOTER)
        for hint in ["执行 /login cursor", "执行 /login openai-codex", "codex login",
                     "~/.pi/agent/models.json", "providers.openrouter.apiKey", "providers.deepseek.apiKey"]:
            assert flat(hint) in flat(text), f"missing login hint {hint!r}\n{text}"
        assert text.count("未登录") >= 5, text
        assert "Select OpenAI Codex login method" not in text, text
        save("ai-not-logged-in")
        close("Escape", FOOTER)
        results.append("all five not-logged-in sections with OAuth, Codex home and models.json hints")

        setup({"openai-codex": codex, "openai": chatgpt, "cursor": cursor})
        run("/ai-usage", FOOTER)
        resize(100, 20)
        wait_for("AI 用量")
        assert_frame(100, 20)
        top = settle()
        for key in ["Down", "j", "k", "Up"]:
            before = settle()
            tmux("send-keys", "-t", "main", key)
            assert settle_to(lambda f: f != before) != before, f"{key} scrolls the focused quota viewport"
            assert_frame(100, 20)
        assert settle_to(lambda f: f == top) == top, "k and Up return to the top"
        tmux("send-keys", "-t", "main", "NPage")
        bottom = settle_to(lambda f: columns(f)[0] != columns(top)[0])
        assert columns(bottom)[0] != columns(top)[0], "PgDn scrolls quota cards"
        assert_frame(100, 20)
        tmux("send-keys", "-t", "main", "PPage")
        assert settle_to(lambda f: f == top) == top, "PgUp returns to top"
        tmux("send-keys", "-t", "main", "Tab")
        before = settle_to(lambda f: "▸ 2" in f)
        assert "▸ 2" in before, "Tab moves focus to the right column"
        tmux("send-keys", "-t", "main", "j")
        after = settle_to(lambda f: columns(f)[1] != columns(before)[1])
        assert columns(after)[0] == columns(before)[0], "right focus leaves quota cards stationary"
        assert columns(after)[1] != columns(before)[1], "Tab then j scrolls right details"
        tmux("send-keys", "-t", "main", "k")
        settle_to(lambda f: columns(f)[1] == columns(before)[1])
        tmux("send-keys", "-t", "main", "Tab")
        before = settle_to(lambda f: "▸ 1" in f)
        assert "▸ 1" in before, "Tab returns focus to the quota column"
        tmux("send-keys", "-t", "main", "-H", "1b", "5b", "3c", "36", "35", "3b", "35", "3b", "38", "4d")
        after = settle_to(lambda f: columns(f)[0] != columns(before)[0])
        assert columns(after)[0] != columns(before)[0], "SGR wheel down moves quota viewport"
        tmux("send-keys", "-t", "main", "-H", "1b", "5b", "3c", "36", "34", "3b", "35", "3b", "38", "4d")
        assert settle_to(lambda f: f == before) == before, "SGR wheel up restores quota viewport"
        before = settle()
        tmux("send-keys", "-t", "main", "-H", "1b", "5b", "3c", "36", "35", "3b", "38", "30", "3b", "38", "4d")
        after = settle_to(lambda f: columns(f)[1] != columns(before)[1])
        assert columns(after)[0] == columns(before)[0], "right wheel leaves quota cards stationary"
        assert columns(after)[1] != columns(before)[1], "SGR wheel scrolls the pointed-at right column"
        assert_frame(100, 20)
        save("ai-scroll-wheel")
        close("Enter", "AI 用量")
        resize(120)
        results.append("default fullscreen; fixed header/footer; Tab focus; arrows/j/k and SGR wheel move viewport")
        assert [(Path(a["credentialSource"]["directory"]) / ".credentials.json").read_bytes() for a in claude_accounts] == claude_before, "Claude credentials unchanged"
        assert all(sorted(p.name for p in Path(a["credentialSource"]["directory"]).iterdir()) == [".credentials.json"] for a in claude_accounts), "no Claude auth writes"
        print("PASS: AI usage TUI (synthetic): " + "; ".join(results))
    except BaseException:
        save("failure")
        raise
    finally:
        subprocess.run(["tmux", "-S", sock, "kill-server"], check=False)
