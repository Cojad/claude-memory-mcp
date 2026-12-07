# cojad-cloud-memory plugin (PLAN 3.1 第 2 層)

讓 Claude Code (本機 CLI 與雲端 session) 每次開 session 都**確定**知道「目前專案的 scope」並先呼叫 `get_index`, 補上原生「依目前路徑自動載入 MEMORY.md」的機制。

- 位置: `plugin/cojad-cloud-memory/` (plugin), `.claude-plugin/marketplace.json` (repo 根目錄的 marketplace, 名稱 `cojad-memory`)
- 名稱為什麼不是 `claude-memory`: Claude Code 保留 `claude-` 開頭的 plugin 名稱 (`claude plugin validate` 會擋), 所以 plugin 叫 `cojad-cloud-memory`, marketplace 叫 `cojad-memory`。

## 做什麼

| 元件 | 內容 |
|---|---|
| SessionStart hook (`startup` / `resume` / `clear` / `compact`) | `node ${CLAUDE_PLUGIN_ROOT}/scripts/session-start.mjs` (exec form, timeout 10 秒)。讀 stdin 的 `cwd`, 算出 scope 與 environment, 輸出 `hookSpecificOutput.additionalContext` (約 300 字): 先呼叫 Claude Memory MCP server 的 `get_index(environment=…, scope=…)`, 照模式指引做, 依 remember 規則存。 |
| `/cojad-cloud-memory:consolidate [scope]` | 叫 Claude 對該 scope 執行 `consolidate`, 再用 remember / forget 整理。 |
| `/cojad-cloud-memory:import-local [scope]` | 叫 Claude 讀本機 `~/.claude/projects/<project>/memory/*.md`, 用 `import_memory_files` 匯入 (只限本機 CLI)。 |

**scope 規則** (與 `src/memory/paths.ts` 的 `normalizeScope` 相同, 程式是複製不是 import):
1. git remote `origin` 的 repo 名稱 (支援 `https://…/owner/repo(.git)`、`git@host:owner/repo.git`、`ssh://…`、`file://`、本機路徑), 去 `.git`、轉小寫、正規化成 `^[a-z0-9][a-z0-9._-]{0,63}$`
2. 沒有 origin → git top-level 資料夾名
3. 不在 git repo → cwd 資料夾名; 但 cwd 是家目錄或根目錄時**不帶 scope**
4. 沒裝 git 時直接讀 `.git/config` (含 worktree 的 `commondir`)

**environment**: `CLAUDE_CODE_REMOTE=true` → `code-cloud` (官方文件: 雲端 session 一定是 `"true"`, 本機不會設), 否則 `code-cli`。

**保證**: 不連網路、不需要 token; 任何錯誤都 exit 0 且不輸出; git 呼叫有 800ms timeout, 實測整支 < 50ms。設環境變數 `CLAUDE_MEMORY_HOOK=off` 可關閉。

## 安裝

### A. 一次裝好本機 + 雲端 (建議): 加到 claude.ai 帳號

plugin 加在 claude.ai 帳號上, 會以 `cojad-cloud-memory@synced` 同步到**雲端 session** (開 session 時下載) 和**本機 CLI** (以 claude.ai 帳號登入、Claude Code v2.1.273+, 每次啟動在背景同步)。hook 在兩邊都會跑。

1. 先 merge 到 `main` (marketplace 讀 repo 的預設分支)。
2. 開 https://claude.ai/customize/plugins → **Add** → **Add marketplace** → 輸入 `Cojad/claude-memory-mcp`。
   - 這是 private repo: 對話框會要求 **Connect GitHub** 並讓 **Claude GitHub App** 能存取這個 repo (只能在 GitHub / claude.ai 介面操作, 不用貼任何 token)。
3. 在列表找到 `cojad-cloud-memory` → **Add**。可開 **Sync automatically** 讓之後的更新自動同步。
4. 開新的雲端 session (現有 session 不會載入)。本機 CLI: 重開 `claude` 或在 session 裡跑 `/reload-plugins`。

替代做法: **Add → Upload plugin**, 上傳 `plugin/cojad-cloud-memory` 資料夾的 zip (zip 內只能有一個 `.claude-plugin/plugin.json`)。缺點是每次更新都要重新上傳。

### B. 只裝本機 CLI (不經 claude.ai)

```
claude plugin marketplace add Cojad/claude-memory-mcp
claude plugin install cojad-cloud-memory@cojad-memory
```
或在 session 裡: `/plugin install cojad-cloud-memory --marketplace Cojad/claude-memory-mcp` (v2.1.275+)。

- private repo: Claude Code 用本機現有的 git 憑證且不會跳出輸入框。沒有 GitHub SSH key 時先 `gh auth login` + `gh auth setup-git`, 並設 `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`。
- 本機這樣裝的 plugin **不會**出現在雲端 session。若同時用了 A, 本機會載入這份並把 synced 那份標成未載入 (同名只載一份), 不會重複提示; 但建議只選一種。

### 前提

- MCP server 已連上: 雲端/聊天用 claude.ai 的「Claude Memory」connector (工具名 `mcp__Claude_Memory__get_index`); 本機也可 `claude mcp add … claude-memory …` (工具名 `mcp__claude-memory__get_index`)。hook 文字用通稱, 兩種都適用。
- `node` 要在 PATH 上。Claude Code 本身是原生執行檔, **不保證**有 Node; 雲端映像有 Node 22。本機 (Windows) 沒有 node 時 hook 會顯示一次非阻斷的錯誤, session 照常, 只是沒有自動載入。

## 驗證

1. 開新 session, 問: 「你收到的 [Claude Memory] 提示中 scope 和 environment 是什麼?」應回答例如 `scope=claude-memory-mcp env=code-cloud`。Claude 的第一個動作應是呼叫 `get_index`。
2. `/plugin` → Installed 應看到 `cojad-cloud-memory@synced` (A) 或 `cojad-cloud-memory@cojad-memory` (B); Errors 分頁應為空。
3. 手動跑 hook (在專案資料夾裡, 不給 stdin 時用目前目錄):
   ```
   node plugin/cojad-cloud-memory/scripts/session-start.mjs
   ```
4. 測試 (無相依套件, Node 22 會自己展開引號裡的 glob, Windows 也適用):
   ```
   node --test "plugin/cojad-cloud-memory/test/*.test.mjs"
   ```
   15 項: URL 解析、正規化、fallback (無 remote / 非 git / 家目錄 / 沒裝 git)、環境偵測、輸出 JSON 形狀與長度、錯誤時靜默 exit 0、< 1 秒。
5. 改 plugin 後: `claude plugin validate ./plugin/cojad-cloud-memory` 和 `claude plugin validate .` (marketplace)。目錄送審用的 README / LICENSE / icon 警告可忽略 (我們不送審)。
6. 不安裝直接試: `claude --plugin-dir ./plugin/cojad-cloud-memory`。

## 更新

1. 改 `plugin/cojad-cloud-memory/`, 跑測試與 validate。
2. **一定要把 `.claude-plugin/plugin.json` 的 `version` 加一** (例 0.1.0 → 0.1.1)。版本沒變, 已安裝的人不會拿到新檔案。
3. merge 到 main 後:
   - A (claude.ai): plugin 頁 **Check for updates** (或已開 **Sync automatically**); 之後的新 session 生效。
   - B (本機): `claude plugin marketplace update cojad-memory` 再 `claude plugin update cojad-cloud-memory@cojad-memory`, 或在 `/plugin` → Marketplaces 開 auto-update。

## 限制

- **claude.ai 聊天不跑 hook** (只載入 skills / commands); 聊天端仍靠 server instructions (第 1 層) 和個人偏好 (第 3 層)。`/cojad-cloud-memory:consolidate` 在聊天中可當 skill 用; `import-local` 在聊天和雲端無意義 (沒有本機記憶), skill 會叫 Claude 直接說明並停止。
- 雲端 **Project 的 thread** 會載入 synced plugin, 但這點只在文件中確認, 尚未實測。
- 本機 CLI 同步 synced plugin 的條件: 用 claude.ai 帳號登入 (不是 API key / `CLAUDE_CODE_OAUTH_TOKEN`)、沒設 `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`、不是 `--bare` / `--safe-mode`。同步在背景進行, 第一次可能要再開一次 `claude` 或 `/reload-plugins` 才生效。
- hook 只負責「提示」; Claude 仍需實際呼叫 `get_index`。MCP server 沒連上時, 提示會叫 Claude 略過。
- `resume` 時舊的 additionalContext 會重播, hook 又會再輸出一次, context 裡可能出現兩份相同提示 (無害)。
- repo 名稱正規化後是空字串 (例如全中文) 時會退到資料夾名; 都不行就不帶 scope。repo 名稱恰好是 `global` 時不當 scope (避免和全域記憶混在一起)。

## 參考

- Plugins on claude.ai (Add marketplace / Upload / private GitHub 需 Claude GitHub App): https://claude.com/docs/plugins/overview
- 各平台支援 (Chat 忽略 hooks; Claude Code 載入): https://claude.com/docs/plugins/platform-support
- Synced plugins (雲端 + 本機, hooks 會載入): https://code.claude.com/docs/en/plugins/loading.md#plugins-synced-from-claude-ai
- 安裝 / 雲端 session 只能用 claude.ai 帳號上的 plugin: https://code.claude.com/docs/en/plugins/install.md
- 雲端不讀 repo 的 `extraKnownMarketplaces`、不讀使用者層級 plugin: https://code.claude.com/docs/en/cloud-environments.md#what-carries-over-from-your-setup
- private marketplace 憑證: https://code.claude.com/docs/en/plugins/host-marketplace.md#grant-access-to-a-private-marketplace
- Hook 格式 (SessionStart、exec form、`${CLAUDE_PLUGIN_ROOT}`、`CLAUDE_CODE_REMOTE`): https://code.claude.com/docs/en/hooks.md
- Claude Code 不需要 Node (原生執行檔): https://code.claude.com/docs/en/setup.md
