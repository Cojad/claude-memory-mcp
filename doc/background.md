# 背景與既有討論摘要

> 整理自 2026-12-07 一個 Claude Code 雲端 session 的討論, 供接手者參考。

## 1. 為什麼要做這個

使用者想要一份「claude cloud memory」, 在 claude.ai 聊天、Claude Code 雲端 session、本機 CLI 之間共用。查過官方文件 (2026-12) 的結論:

| 記憶 | 實際範圍 |
|---|---|
| claude.ai 聊天記憶 (「Who X is …」那種摘要) | 只有 Chat 與 Cowork; 文件沒提 Claude Code, 雲端 session 實測也收不到 |
| Claude Code 自動記憶 (`~/.claude/projects/<proj>/memory/`) | 官方明寫只存在單一電腦, 不跨機器或雲端環境 |
| `~/.claude/CLAUDE.md` | 只在那台電腦; 雲端要靠環境 setup script 每次寫一份 |
| repo 的 `CLAUDE.md` | 雲端與本機都會讀 (跟著 repo 走) |
| claude.ai 個人偏好 | 文件沒說會套用到 Claude Code, 但雲端 session **實測看得到** |
| claude.ai 上的 skills / plugins | 官方說雲端 session 會載入, CLI 會同步 |
| claude.ai connector | 官方說會帶進雲端 session; **實測**: 使用者的 Gmail、Google Calendar、Claude Docs、Artifacts、Dynadot connector 都自動出現在雲端 session |

參考文件: https://code.claude.com/docs/en/memory.md 、 https://code.claude.com/docs/en/cloud-environments.md 、 https://code.claude.com/docs/en/mcp.md 、 https://code.claude.com/docs/en/plugins/install.md

考慮過兩個方案:
- **A (採用)**: 自架遠端 MCP server, 加成 claude.ai connector → 唯一能同時涵蓋聊天、雲端、本機的做法。
- B: 私人 GitHub repo 存 markdown + claude.ai skill 教 Claude 讀寫 → 聊天端要另接 GitHub, 讀寫要走 git, 較笨重。

注意: 「把 MCP server 當跨環境記憶」不是官方文件寫的模式, 是從 connector 的行為推論, 做完要在三個環境實測。

## 2. 使用者 (Cojad) 的工作方式

- 慣用繁體中文溝通; 喜歡先看 plan 再動手, 但授權後希望 Claude 自行做完, 只在重大爭議時才停下來商量。
- **ship 規則** (詳見 `CLAUDE.md`): 「ship」先給 commit summary 審查; 「ship!」直接 commit、merge、deploy。沒說 ship 不要 commit。
- 對同一個 Artifact 做第二次以上的修改前要先問。
- GitHub 帳號 `Cojad`。注意: 雲端 session 的 gh 身分是 session 開始時綁定的, 在 session 內無法切換。

## 3. 雲端 session 的環境陷阱 (實際踩過)

- **網路允許清單**: 雲端環境預設只能連套件 registry 等; 要連自己的網域 (例如測試本服務的網域) 要把它加進環境的 allowed hosts。
- **Node 的 fetch 不走代理**: 執行 Node 腳本打外部網址要加 `NODE_USE_ENV_PROXY=1`。
- **不能在雲端 session `wrangler deploy`**: 把 Cloudflare token 存成雲端環境的「網路密鑰」時, 代理會覆寫所有送往 `api.cloudflare.com` 的 `Authorization` header, 導致 wrangler 上傳 assets (要用臨時 JWT) 時 401。所以部署一律走 GitHub Actions。(沒有 assets 的 Worker 也許能成功, 但不要依賴。)
- **GitHub API**: 只有 repo 範圍的 REST API 可用 (`gh api repos/...`), 不能用 `gh pr` 等 porcelain; Actions 執行紀錄可以用 `repos/{owner}/{repo}/commits/{sha}/check-runs` 查。
- **部署 workflow 建議**: 每次 push/PR 跑測試 (`wrangler dev` + 端對端測試); push 到 main 時測試通過才 deploy, 最後抓線上內容核對。需要 repo secret `CLOUDFLARE_API_TOKEN` (使用者自己在 GitHub 設定; 建議只限單一 Cloudflare 帳號、Workers 權限), 並在 `wrangler.jsonc` 寫明 `account_id`, 否則 token 可存取多個帳號時 deploy 會卡在選帳號。
- **秘密怎麼給**: 不要請使用者把秘密貼進對話; 需要 Cloudflare API 的指令 (例如 `wrangler secret put`) 在雲端 session 跑不了, 改成 GitHub Actions 從 repo secrets 設定, 或請使用者在本機執行。
- **Stop hook**: 這個雲端環境有 hook 會要求 commit 未追蹤的檔案; 使用者的 ship 規則優先, 不要因 hook 自行 commit。
