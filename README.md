<p align="center"><img src="assets/logo.svg" alt="Cojad Cloud Memory logo" width="120" height="120"></p>

# Cojad Cloud Memory

讓 **Claude Code 雲端環境**、本機 Claude Code CLI 與 claude.ai 聊天共用同一份「Claude 記憶」的遠端 MCP server。可以自架在自己的 Cloudflare 帳號上。

- 記憶以原生 Claude Code 記憶檔的格式儲存, 可以在線上 VS Code 直接瀏覽與編輯
- **實驗性的個人專案**。作者的實例 `https://memory.cojad.com` 開放試用: 用 GitHub 或 Google 登入就會自動建立帳號 (每個帳號有用量上限, 不保證不中斷)。長期使用建議 **fork 後自架**在自己的 Cloudflare 帳號 (見第 7 節與 [`doc/DEPLOY.md`](doc/DEPLOY.md) 第 7 節)。以下說明以 `memory.cojad.com` 為例, 自架時換成你的網域
- MIT 授權

> 本專案是社群作品, 不是 Anthropic 官方專案, 與 Anthropic 沒有隸屬或背書關係。「Claude」是 Anthropic 的商標。

## 1. 為什麼做這個

**Claude Code 雲端環境沒有記憶。** 每建一個雲端環境 (session), Claude 對你的個人偏好都是一張白紙:

- 官方能用來客製化的, 只有 claude.ai 設定裡「Instructions for Claude」(個人偏好) 那一小段文字。
- 雲端環境直接拔掉了整個 memory 系統: 即使在同一個雲端環境裡, 除了 repo 的 `CLAUDE.md` 之外沒有任何記憶機制可用, session 學到的東西結束就消失。
- 其他記憶也各自被關在自己的地方, 彼此不相通:

| 記憶 | 實際能用的範圍 |
|---|---|
| Claude Code 自動記憶 (`~/.claude/projects/<proj>/memory/`) | 只存在單一電腦; 雲端環境沒有 |
| claude.ai 聊天記憶 | 只在聊天與 Cowork, 不進 Claude Code |
| `~/.claude/CLAUDE.md` | 只在那台電腦 |
| repo 的 `CLAUDE.md` | 跟著 repo 走, 但只適合放專案規則, 不是個人記憶 |
| claude.ai 個人偏好 | 雲端環境看得到, 但只有一小段文字, Claude 也不能自己寫入 |

**解法**: 自架一個遠端 MCP server, 加成 claude.ai 的自訂 connector。connector 會自動帶進每一個雲端環境, 本機 CLI 也能連, 於是三個地方讀寫的是同一份記憶; Claude 學到你的偏好時自己存, 下次在任何環境開工時自己讀。

更完整的調查與背景見 [`doc/background.md`](doc/background.md)。

## 2. 功能

### 2.1 原生格式的記憶檔

每條記憶是一個帶 frontmatter 的 `.md` 檔, 和本機 Claude Code 的自動記憶格式相同; 每個範圍 (scope) 有一份自動產生的 `MEMORY.md` 索引。

```
/
├── global/                      ← 跨專案的記憶 (個人偏好、工作習慣)
│   ├── MEMORY.md                ← 索引 (自動產生, 唯讀)
│   └── ship-flow.md
└── projects/
    └── claude-memory-mcp/       ← 一個專案一個資料夾 (scope = git remote 的 repo 名稱)
        ├── MEMORY.md
        └── deploy-via-actions.md
```

```markdown
---
name: ship-flow
description: 「ship」先給 commit summary 審查；「ship!」直接 commit/merge/deploy
modified: 2026-12-07T22:38:17Z
metadata:
  type: feedback
---

使用者說「ship」時, 先給 commit summary 審查, 不要先 commit ...

**Why:** 使用者要在 commit 前審查 commit summary (2026-12-07)。
**How to apply:** 任何 repo 的 commit / merge / deploy 前先確認使用者有沒有說 ship。

相關: [[artifact-edit-confirm]]
```

- 分類: `user` (你是誰、偏好) / `feedback` (Claude 該怎麼做事) / `project` (程式碼看不出來的專案決定) / `reference` (外部資源的指標)。`feedback`、`project` 必須寫 Why 與 How to apply。
- `projects/<scope>/` 可以整包放回本機 `~/.claude/projects/<proj>/memory/` 直接使用; 本機記憶也能匯入。

### 2.2 MCP 工具

| 工具 | 用途 |
|---|---|
| `get_index` | 開工時先呼叫: 回傳記憶模式說明 + global 與目前專案的 `MEMORY.md` |
| `recall` | 全文搜尋 (支援中文) 或依名稱讀取完整記憶 |
| `remember` | 新增或更新一條記憶; 會提示可能重複的記憶 |
| `forget` | 刪除 (可從版本紀錄還原) |
| `list_scopes` | 列出已有的 scope |
| `get_preferences` / `set_preferences` | 讀取 / 切換本機記憶分工模式 |
| `import_memory_files` | 匯入本機記憶資料夾的檔案 |
| `consolidate` | 整理某個 scope: 找出重複、過期、太短的記憶 |
| prompt `consolidate-memory` | 同上, 給支援 MCP prompt 的 client |

「什麼時候要存、什麼絕對不能存」的規則寫在工具說明裡, 每個環境的 Claude 都看得到: 你糾正 Claude、說出偏好、確認某個不明顯的做法、說「記住…」時存; 秘密、repo 已經記錄的事、只跟這次對話有關的事不存。

### 2.3 自動載入

本機 Claude Code 會依目前 repo 自動把 `MEMORY.md` 放進 context; MCP 沒有這種推送機制, 所以用三層補上:

1. **server instructions**: 連線時把記憶模式與 `global/MEMORY.md` 放進 Claude 的 system prompt。
2. **`cojad-cloud-memory` plugin**: Claude Code 每次開 session 時, 依 git remote 算出目前專案的 scope, 提示 Claude 先呼叫 `get_index`。
3. **工具說明與個人偏好**: 再寫一次「開工先呼叫 get_index」, 給 claude.ai 聊天這類不跑 hook 的環境。

### 2.4 本機記憶分工模式

本機 CLI 同時有自己的自動記憶, 可以選擇兩套怎麼分工 (在 `/settings` 或對 Claude 說都能改, 也能依專案個別設定):

| 模式 | 本機 CLI 的做法 |
|---|---|
| `split` (預設) | 跨環境有用的存雲端; 只跟這台電腦有關的 (本機路徑、工具設定) 存本機 |
| `mcp_only` | 全部存雲端; 請自己在本機設 `"autoMemoryEnabled": false` 關掉本機自動記憶 |
| `local_first` | 照原本方式存本機; 只有你的偏好或明確要求時才存雲端 |

雲端環境與 claude.ai 聊天沒有本機記憶, 一律存雲端。

### 2.5 安全與資料保護

- **拒收秘密**: 所有寫入 (MCP、線上編輯器、匯入) 都會檢查; 偵測到 token (GitHub、AWS、Anthropic、OpenAI、Slack、Stripe、Google、npm)、私鑰、JWT、網址內的帳密、`password=…` 這類寫法或高亂度長字串就拒絕寫入。commit hash、UUID 不會被誤擋。
- **版本紀錄**: 每次修改都保留舊版本, 刪除是軟刪除, 都能還原 (直到你在 `/account` 清除全部歷史)。
- **索引上限**: `MEMORY.md` 遵守原生上限 (200 行、約 25KB、每行約 150 字元), 超出時提示執行整理。
- **帳號**: 只用 GitHub 或 Google 登入 (不使用、也不儲存密碼), 兩者可綁定在同一個帳號; 開放註冊, 沒有邀請碼, 第一次登入就建立帳號; 不依 email 自動合併帳號; 每個帳號的資料互相隔離。
- **用量上限**: 因為開放註冊, 每個帳號最多 2000 條記憶、總共 10 MB (不含 `MEMORY.md` 與版本紀錄; 單檔另有大小限制)。所有寫入路徑 (MCP `remember` / `import_memory_files`、線上編輯器、zip 匯入) 都會檢查, 超過時以中文錯誤拒絕寫入; 更新既有記憶或把它改小永遠可以。自架時可在 `wrangler.jsonc` 的 `MAX_MEMORIES_PER_USER`、`MAX_TOTAL_BYTES_PER_USER` 調整。
- **自己清除資料**: `/account` 的「危險操作」可以清除全部歷史 (版本紀錄與已刪除的記憶)、重置全部記憶 (帳號與 connector 保留), 或永久刪除帳號 (所有資料一起刪除, 並撤銷所有已授權應用程式的 token)。都要輸入確認文字, 無法復原。

## 3. 線上 VS Code (`/edit`)

登入後打開 `https://memory.cojad.com/edit`, 就是一個真正的 VS Code 工作台 (開源版 Code-OSS 1.149.0, MIT 授權, 繁體中文介面), 左側檔案樹就是你的記憶資料夾。

- **編輯與存檔**: 存檔時會驗證格式與秘密; 驗證失敗會跳出錯誤通知, 也列在「問題」面板; 存檔成功後顯示伺服器存下的標準格式。
- **新增**: 新檔先以範本草稿開啟, 通過驗證才寫進伺服器。新增 `projects/` 底下的資料夾 = 新增一個專案 scope。
- **改名**: 改記憶的檔名時, frontmatter 的 `name` 與其他記憶裡指向它的 `[[連結]]` 會一起更新。專案資料夾也能改名。
- **刪除**: 軟刪除, 可從版本紀錄還原。
- **`MEMORY.md` 唯讀**: 由伺服器自動產生 (分頁上有鎖頭)。

### 側邊欄「Claude 記憶」

左側活動列的書本圖示 (或左下角的「Claude 記憶」) 打開側邊欄, 有四個區塊:

- **快速操作**: 帳號、設定、匯出 zip、匯入 zip (都在新分頁開啟)、重新整理、登出 (回到登入頁)、危險操作 (在新分頁開啟帳號頁的清除歷史 / 重置記憶 / 刪除帳號; 編輯器與 MCP 都不能直接執行這些操作)。
- **目前檔案**: 目前編輯中記憶的名稱、分類、scope、說明、最後修改時間、目前版本, 以及相關記憶 (`[[連結]]`, 先找同一個 scope 再找 global; 點一下開啟)。
- **版本紀錄**: 目前檔案的各個版本 (「第 N 版・時間」, 目前的版本標「目前」)。點一個版本與目前內容並排比對; 右邊的還原按鈕會先確認再還原 (還原本身也會留下新版本)。存檔、還原、切換檔案時自動更新。
- **分工模式**: 本機 Claude Code CLI 的分工模式 (split / mcp_only / local_first) 與各專案的覆寫; 點一下就能變更、新增或移除, 立即生效 (與 `/settings`、MCP `set_preferences` 是同一份設定)。

右下角狀態列:

- **帳號 (人像圖示 + 名稱)**: 滑過顯示帳號摘要; 點一下顯示帳號資訊 (顯示名稱、email、角色、登入方式、建立日期、記憶數量), 可再開啟帳號頁。
- **`模式: <mode>` (雲朵圖示)**: 目前的預設分工模式, 點一下變更。

檔案的標題列有「顯示版本紀錄」與「還原版本」按鈕, `…` 選單裡有「開啟設定頁」; 檔案總管的右鍵選單有版本紀錄、還原與「複製記憶名稱」(複製 `ship-flow` 這種名稱)。

### 命令

按 `Ctrl+Shift+P` (macOS: `Cmd+Shift+P`) 開啟命令選擇區, 輸入 `記憶` 或英文的 `Memory` 都找得到:

| 命令 | 英文 | 作用 |
|---|---|---|
| `記憶: 顯示版本紀錄` | `Memory: Show History` | 列出目前檔案的版本, 選一個與目前內容並排比對 (diff) |
| `記憶: 還原版本` | `Memory: Restore Version` | 把目前檔案還原成選定的版本 (還原本身也會留下新版本) |
| `記憶: 重新整理` | `Memory: Refresh` | 重新讀取伺服器上的檔案樹、內容與側邊欄 (在別的環境改過記憶時使用) |
| `記憶: 匯出 zip` | `Memory: Export (zip)` | 下載整個記憶樹的 zip (原生目錄結構) |
| `記憶: 匯入 zip` | `Memory: Import (zip)` | 在新分頁開啟設定頁的匯入區塊 |
| `記憶: 開啟設定頁` | `Memory: Open Settings Page` | 在新分頁開啟 `/settings` |
| `記憶: 開啟帳號頁` | `Memory: Open Account Page` | 在新分頁開啟 `/account` |
| `記憶: 開啟危險操作 (清除歷史、重置記憶、刪除帳號)` | `Memory: Open Danger Zone (Purge History, Reset, Delete Account)` | 在新分頁開啟 `/account#danger` (要在網頁上輸入確認文字才會執行) |
| `記憶: 顯示帳號資訊` | `Memory: Show Account Info` | 顯示帳號資訊 |
| `記憶: 變更分工模式` | `Memory: Change Memory Mode` | 變更預設分工模式 |
| `記憶: 新增專案覆寫` | `Memory: Add Project Override` | 讓某個專案用不同的分工模式 |
| `記憶: 複製記憶名稱` | `Memory: Copy Memory Name` | 複製目前記憶的名稱 |
| `記憶: 顯示側邊欄` | `Memory: Show Sidebar` | 打開「Claude 記憶」側邊欄 |
| `記憶: 登出` | `Memory: Sign Out` | 登出並回到登入頁 |

## 4. 開始使用

### claude.ai 聊天

1. claude.ai → Settings → Connectors → **Add custom connector**: 名稱 `claude-memory`, URL `https://memory.cojad.com/mcp`, 用 GitHub 或 Google 登入 (第一次登入會自動建立帳號) 並同意授權。
2. (建議) 在 claude.ai 個人偏好加上:
   ```
   你可以使用 claude-memory connector 作為跨環境記憶:
   - 開始工作時先呼叫 get_index (在 Claude Code 中 scope 用目前 repo 名稱; 聊天中沒提到專案就不帶 scope), 並照它回傳的分工模式做。
   - 我糾正你、說出偏好、確認不明顯的做法、或說「記住」時, 用 remember 存起來。
   - 絕對不要存密碼、token 等秘密。
   ```

### Claude Code 雲端環境

1. 上面的 connector 會自動帶進每個雲端環境, 不用另外設定。
2. 安裝自動載入 plugin: https://claude.ai/customize/plugins → **Add → Add marketplace** → `Cojad/claude-memory-mcp` (repo 為 private 時需依畫面連接 GitHub 並授權 Claude GitHub App) → 加入 **`cojad-cloud-memory`**, 建議開啟自動同步。
3. 開新的雲端 session, Claude 一開始就會呼叫 `get_index`。

### 本機 Claude Code CLI

1. 每台電腦執行一次, 然後在 Claude Code 裡用 `/mcp` 完成登入授權:
   ```bash
   claude mcp add --transport http --scope user claude-memory https://memory.cojad.com/mcp
   ```
2. plugin: 以 claude.ai 帳號登入 Claude Code (v2.1.273 以上) 時, 上面加到帳號的 plugin 會自動同步。hook 用 Node.js 執行, Windows 需要安裝 Node.js。
3. 在 `/settings` 選擇本機記憶分工模式。
4. 匯入既有的本機記憶: 在專案裡執行 `/cojad-cloud-memory:import-local`, 或在 `/settings` 上傳 zip。

### 網頁

| 頁面 | 用途 |
|---|---|
| `/login` | 用 GitHub / Google 登入; 第一次登入自動建立帳號 |
| `/edit` | 線上 VS Code |
| `/settings` | 本機記憶分工模式 (全域與各專案)、zip 匯出匯入 |
| `/account` | 綁定登入方式、查看用量; 危險操作: 清除全部歷史、重置記憶、刪除帳號; 管理員可查看使用者 |
| `/tos` | 服務條款與隱私權政策 (中英, 公開; `/privacy` 轉到隱私權段落) |

要用 GitHub 和 Google 登入同一個帳號: 先用其中一個登入, 再到 `/account` 綁定另一個 (系統不會依 email 自動合併)。

## 5. Plugin 指令

| 指令 | 作用 |
|---|---|
| `/cojad-cloud-memory:consolidate [scope]` | 整理該 scope 的記憶: 合併重複、更新過期內容、刪掉容易再查到的 |
| `/cojad-cloud-memory:import-local [scope]` | 把本機 `~/.claude/projects/<project>/memory/*.md` 匯入雲端 (僅本機 CLI) |

安裝、驗證、更新方式見 [`doc/PLUGIN.md`](doc/PLUGIN.md)。

## 6. 已知限制

- **claude.ai 聊天不執行 plugin hook**: 聊天端靠工具說明與個人偏好讓 Claude 自己呼叫 `get_index`。
- **MCP 改不了本機設定**: 選 `mcp_only` 時要自己關掉本機自動記憶。
- **本機 hook 需要 Node.js**: 沒有時只會出現一次錯誤提示, session 照常, 只是不會自動載入。
- **線上 VS Code**:
  - 沒有 Markdown 預覽 (webview 需要獨立子網域)。
  - 沒有全文搜尋與 `Ctrl+P` 搜檔名 (需要 VS Code 的實驗性 API)。
  - 第一次載入約 25 MB (之後由瀏覽器快取)。
  - 依賴第三方建置: Code-OSS 來自個人開發者 (YieldRay) 發布的 npm 套件 `code-oss`; 已驗證建置來源並固定版本, 但仍是信任該建置管線。
- **尚未實測**: 本機 CLI 與 plugin 在 Windows 上的實際運作。
- **離線備份暫停**: 公開 repo 的 Actions artifact 任何人都能下載, 所以每週 D1 備份 workflow 已暫停, 改成加密前只靠 Cloudflare D1 Time Travel (見 `doc/DEPLOY.md` 第 5 節)。
- **回滾不還原資料表**: 回滾 Worker 版本不會撤銷已套用的 D1 migration。
- **實驗性的公開實例**: `memory.cojad.com` 由個人維運, 開放試用但不保證服務與資料; 重要記憶請定期匯出 zip, 或自架。
- **只能用 GitHub / Google 登入**: 2026-12-11 起移除帳號密碼登入; 先前只用密碼登入的帳號無法再登入。
- **刪除單條記憶會留下版本紀錄**: 要徹底清掉, 在 `/account` 清除全部歷史或刪除帳號。

## 7. 自架

本專案是實驗性的個人專案, 最穩妥的用法是 fork 後部署到自己的 Cloudflare 帳號 (免費方案即可)。

1. Fork 本 repo。
2. 依 [`doc/DEPLOY.md`](doc/DEPLOY.md) 第 7 節修改 `wrangler.jsonc` (Cloudflare account、網域、OAuth Client ID、管理員 GitHub 帳號、用量上限)。
3. 建立 GitHub OAuth App (建議, 幾分鐘就好); Google 登入是選用的, 要先完成 Google Cloud 的 OAuth 同意畫面設定與發布, 步驟較長 (見 DEPLOY.md 第 2 節)。
4. 在 repo 設定 secrets: 必要的 `CLOUDFLARE_API_TOKEN`、`SESSION_SECRET`, 以及 `GH_OAUTH_CLIENT_SECRET`、`GOOGLE_OAUTH_CLIENT_SECRET` 至少一個 (沒設的登入方式會自動隱藏)。
5. Push 到 `main`, GitHub Actions 會自動建立 D1 / KV、套用 migration 並部署。
6. 用 `ADMIN_GITHUB_LOGIN` 設定的 GitHub 帳號登入, 成為管理員 (可在 `/account` 查看使用者)。註冊是開放的: 任何人用 GitHub / Google 登入就會建立帳號; 目前沒有關閉註冊的設定, 每個帳號受第 2.5 節的用量上限限制。

架構與本機開發見 [`doc/DEVELOPMENT.md`](doc/DEVELOPMENT.md)。

## 8. 文件

| 文件 | 內容 |
|---|---|
| [`doc/PLAN.md`](doc/PLAN.md) | 實作計畫、設計決定與施工階段 |
| [`doc/background.md`](doc/background.md) | 為什麼做、官方記憶機制調查、雲端環境的陷阱 |
| [`doc/reference.md`](doc/reference.md) | 本機 Claude Code 記憶機制原文、consolidate-memory skill |
| [`doc/DEVELOPMENT.md`](doc/DEVELOPMENT.md) | 架構與本機開發 |
| [`doc/DEPLOY.md`](doc/DEPLOY.md) | 部署、回滾、備份 |
| [`doc/PLUGIN.md`](doc/PLUGIN.md) | 自動載入 plugin |
| [`SECURITY.md`](SECURITY.md) | 回報安全問題 |

## 9. 授權

[MIT](LICENSE) © 2026 Cojad。

線上編輯器使用 Code-OSS (MIT, © Microsoft Corporation), 授權與第三方聲明見 [`editor/licenses/`](editor/licenses/); 其他依賴套件各自依其授權 (MIT / Apache-2.0)。
