---
name: import-local
description: Import this machine's native Claude Code auto-memory files (~/.claude/projects/<project>/memory/*.md) into the user's Claude Memory MCP server with import_memory_files. Local Claude Code CLI only.
argument-hint: "[scope]"
disable-model-invocation: true
---

把這台電腦上原生 Claude Code 自動記憶匯入 Claude Memory。只在本機 CLI 有意義 (雲端 session 沒有本機記憶, 遇到就告訴使用者並停止)。

1. 找記憶資料夾: `~/.claude/projects/<project>/memory/` (Windows 是 `%USERPROFILE%\.claude\projects\<project>\memory\`)。`<project>` 是目前專案路徑把非英數字元換成 `-` 的結果 (例 `C:\code\foo` → `C--code-foo`)。列出 `~/.claude/projects/` 找最符合目前路徑的資料夾; 不確定時列出候選讓使用者選。
2. 決定 scope: 參數 (`$ARGUMENTS`) 優先, 否則用本 session 開頭 [Claude Memory] 提示的 scope, 否則依 scope 規則 (git remote repo 名稱 / 資料夾名)。
3. 讀該資料夾所有 `*.md` (跳過 `MEMORY.md`), 每個檔案的 name 是檔名去掉 `.md`, content 是完整內容 (含 frontmatter)。若內容像秘密 (密碼、token、金鑰) 先排除並告知使用者。
4. 呼叫 Claude Memory MCP server 的 `import_memory_files` 工具 (scope + files)。不要自動設 overwrite=true; 有 conflict 時列給使用者決定。
5. 回報匯入成功、無效 (原因)、衝突的檔案。若使用者的記憶模式是 `mcp_only`, 提醒可在本機設 `"autoMemoryEnabled": false`; 不要自行刪除本機檔案。
