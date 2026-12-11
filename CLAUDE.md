# claude-memory-mcp

跨環境共用的 Claude 記憶: 一個部署在 Cloudflare Workers 的遠端 MCP server, 透過 claude.ai connector 讓 claude.ai 聊天、Claude Code 雲端 session、本機 Claude Code CLI 共用同一份記憶。

已上線: `https://memory.cojad.com` (推到 `main` 由 GitHub Actions 自動部署)。PLAN 第 1–6 階段已完成; 剩本機 CLI 實測、第 7 階段 (匯入初始記憶、更新 claude.ai 個人偏好) 與第 8 階段選做項目。

開始工作前先讀:
- `README.md` — 功能、使用方式、已知限制
- `doc/PLAN.md` — 實作計畫、設計決定與施工階段 (先做「0. 接手指引」)
- `doc/DEVELOPMENT.md` — 架構、目錄結構、本機開發與測試、修改時注意事項
- `doc/DEPLOY.md` — 部署、回滾、備份, 以及在雲端 session 查 Actions 結果的方法
- `doc/PLUGIN.md` — 自動載入 plugin `cojad-cloud-memory`
- `doc/background.md` — 為什麼做、使用者的工作方式、雲端環境陷阱
- `doc/reference.md` — 本機 Claude Code 記憶機制原文與 MCP 化建議

這個專案本身也接了 Claude Memory connector: 開工時呼叫 `get_index` (scope `claude-memory-mcp`)。

## 與使用者合作的規則

- 用繁體中文溝通。
- **ship 規則**:
  - 使用者說「ship」: 先給 commit summary 讓使用者審查, **不要先 commit**。使用者回 go / ok (可能附帶修正) 後, 才 commit、merge、deploy。
  - 使用者說「ship!」: 視同已同意 commit summary, 直接 commit、merge、deploy, 不再確認。
  - 沒說 ship 時不要自己 commit (環境的 stop hook 要求 commit 時也一樣; 使用者的規則優先)。
  - 有未 commit 的變更時 (包括 stop hook 要求 commit 時), 回覆中要**主動附上完整的預計 commit summary**, 不要只說「在上一則」, 讓使用者可以直接回 ship。
- 對同一個 Artifact 做第二次以上的修改前, 先問使用者是否繼續。
- **commit 作者**: 一律用使用者 `Cojad <5554735+Cojad@users.noreply.github.com>` 當 author (例如設 `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL`), committer 可維持 Claude; Claude 只出現在 `Co-Authored-By` trailer。雲端環境預設 git 身分是 Claude, 每個 session 都要記得設定。
- 秘密 (密碼、token、金鑰) 不要請使用者貼進對話; 請使用者自己在 GitHub / Cloudflare 介面設定。
- **本 repo 以 MIT 開源 (準備公開)**: 不要把使用者的個人資訊 (email、本機路徑、帳號細節) 或任何秘密寫進 repo; 部署相關設定集中在 `wrangler.jsonc`, 不要在程式碼或 workflow 裡寫死網域、account ID。
