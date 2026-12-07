---
name: consolidate
description: Clean up one scope of the user's Claude Memory (merge duplicates, drop stale or wrong memories) with the consolidate tool of the Claude Memory MCP server. Run when the user asks to tidy / consolidate memory, or when get_index says the index is over its limits.
argument-hint: "[scope]"
disable-model-invocation: true
---

整理 Claude Memory 的一個 scope。

1. 決定 scope: 若使用者有給參數 (`$ARGUMENTS`) 就用它; 否則用本 session 開頭 [Claude Memory] 提示裡的 scope; 都沒有就依 get_index 說明的 scope 規則 (git remote 的 repo 名稱, 沒有 remote 用資料夾名; 跨專案的記憶用 "global")。不確定時先問使用者。
2. 呼叫 Claude Memory MCP server (claude.ai connector「Claude Memory」或本機 claude-memory) 的 `consolidate` 工具, 帶上這個 scope。
3. 照它回傳的整理指引, 用 `remember` / `forget` 做修改 (合併重複、更新過期內容、刪除錯誤的記憶; 改動前先確認內容, 不確定的先問使用者)。
4. 最後用幾行列出改了什麼 (合併 / 更新 / 刪除各幾條、哪些)。
