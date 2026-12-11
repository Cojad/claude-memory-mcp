# 架構與開發

使用說明見 [`README.md`](../README.md); 部署見 [`DEPLOY.md`](DEPLOY.md)。

## 1. 架構

```
                 ┌──────────────────── Cloudflare Worker (memory.cojad.com) ────────────────────┐
claude.ai /  ───►│ /mcp                    MCP server (Streamable HTTP, OAuth 2.1 bearer token)  │
Claude Code      │ /authorize /token       OAuth 授權伺服器 (workers-oauth-provider, DCR + CIMD)  │
                 │ /register /.well-known                                                         │
瀏覽器 ─────────►│ /login                  登入: GitHub / Google (開放註冊)                        │
                 │ /account /settings      帳號、用量、危險操作、分工模式、zip 匯出匯入            │
                 │ /edit  /edit/static/*   Code-OSS web 工作台 + memory:/ 檔案系統擴充             │
                 │ /api/fs/* /api/export.zip /api/import   檔案 API (網頁 session)                 │
                 │ /health                                                                        │
                 └───────────────┬───────────────────────────────┬───────────────────────────────┘
                                 │                               │
                       D1 (SQLite + FTS5 trigram)        KV (OAuth client / token)
```

- **以檔案為準**: D1 的 `files` 表存記憶檔的完整內容; `memory_index` 與 `memory_fts` 是從檔案解析出的衍生資料 (`MemoryStore.rebuildDerived()` 可重建)。MCP 的 `remember` 與編輯器存檔走同一條寫入路徑: normalize → validate (含秘密偵測) → serialize → 一個 D1 batch 寫入檔案、舊版本、索引與 FTS → 重新產生該 scope 的 `MEMORY.md`。
- **MCP**: 用 `agents` 的 `createMcpHandler` (stateless, MCP SDK v2), 每個請求依 `ctx.props.userId` 建一個 `McpServer`; 不用 Durable Object (`McpAgent` 已 deprecated)。server instructions 每次連線依使用者產生 (分工模式 + `global/MEMORY.md`)。
- **認證**: `workers-oauth-provider` 處理 MCP client 的 OAuth (DCR、Client ID Metadata Document、PKCE、refresh token 輪替); `/authorize` 導到我們自己的登入頁, 登入後 `completeAuthorization({ props: { userId } })`。登入只有 GitHub / Google (`src/web/upstream.ts`, client ID 與 secret 都設定才顯示); 不認得的身分第一次登入就建立帳號 (`signInOrSignUp`), 不依 email 合併; 綁定其他登入方式要從 `/account` 明確操作。網頁用 HMAC 簽章 cookie + D1 `web_sessions` (可撤銷), POST 表單有 CSRF token, 檔案 API 要求 `X-Requested-With: memory-editor` 與同源。
- **線上編輯器**: `scripts/build-edit.mjs` 從 npm 套件 `code-oss` 取出 Code-OSS web 工作台到 `public/` (gitignored), 主程式壓縮後切成兩段 (Workers 單檔上限 25 MiB), 由 Worker 串流接回。`editor/extension/` 是內建的 web extension, 註冊 `memory:/` FileSystemProvider 對接 `/api/fs/*`; 側邊欄 (TreeView) 與狀態列在 `views.ts`, 用 `/api/me`、`/api/preferences`、`/api/logout`。webview 在這個部署無法使用 (每個 webview 需要獨立 origin), UI 只用原生元件。

### 技術選型

| 用途 | 套件 / 服務 |
|---|---|
| 執行環境 | Cloudflare Workers (`nodejs_compat`, `global_fetch_strictly_public`) |
| MCP | `agents` 0.35 (`createMcpHandler`)、`@modelcontextprotocol/server` 2.4.0、`zod` 4 |
| OAuth 授權伺服器 | `@cloudflare/workers-oauth-provider` 1.4 |
| 儲存 | D1 (SQLite + FTS5 trigram, 支援中文搜尋)、KV (OAuth) |
| 線上編輯器 | Code-OSS web 1.149.0 (`code-oss` npm 套件, MIT)、`esbuild` (壓縮) |
| zip | `fflate` 0.8.2 |
| 測試 | `vitest`、`node --test`、`@modelcontextprotocol/client`、Playwright (Chromium) |

### D1 資料表

| migration | 表 |
|---|---|
| `0001_init.sql` | `users`、`preferences`、`files`、`file_versions`、`memory_index`、`memory_fts` |
| `0002_accounts.sql` | `identities`、`web_sessions`; `invites`、`login_throttle` (已停用, 見 0004) |
| `0003_directories.sql` | `directories` (保留空的專案資料夾) |
| `0004_oauth_only.sql` | 不建表: 移除密碼登入與邀請碼的資料 (刪除 provider `password` 的 identities、密碼 session、全部 invites 與 login_throttle) |

`invites`、`login_throttle` 兩張表與 `identities` 的 `password_hash` / `salt` / `iterations` 欄位已經沒有程式使用, 但 0004 沒有刪掉它們: migration 在新程式部署前套用, 那幾分鐘舊程式還在讀這些表。之後若要刪表, 另寫一個 migration (那時線上已沒有用到它們的版本)。

每個帳號的資料:

| 資料 | 位置 | 清除全部歷史 | 重置記憶 | 刪除帳號 |
|---|---|---|---|---|
| `users`、`identities`、`web_sessions`、`preferences` | D1 | 保留 | 保留 | 刪除 |
| 目前的記憶檔 (`files` 未刪除的列)、`memory_index`、`memory_fts` | D1 | 保留 | 刪除 | 刪除 |
| 已刪除的檔案 (`files.deleted_at` 有值)、`file_versions` | D1 | 刪除 | 刪除 | 刪除 |
| `directories` | D1 | 保留 | 刪除 | 刪除 |
| OAuth grant / token (`grant:<userId>:…`、`token:<userId>:…`) | KV | 保留 | 保留 | 撤銷 (`listUserGrants` + `revokeGrant`) |

三個操作都在 `src/store/accounts.ts` (`purgeHistory`、`resetMemories`、`deleteAccount`), 各用一個 D1 batch (一個 transaction); 刪除帳號先撤銷 KV 裡的 grant, 失敗就不動 D1, 可以重試。D1 會檢查 foreign key, 所以先刪子表。新增以使用者為單位的表時, 要一併加進這些函式與 `test/worker/accounts.test.ts` 的 `TABLES`。

用量上限 (`src/store/quota.ts`, `wrangler.jsonc` 的 `MAX_MEMORIES_PER_USER` 預設 2000、`MAX_TOTAL_BYTES_PER_USER` 預設 10 MB) 只算未刪除的記憶檔 (不含 `MEMORY.md` 與版本紀錄), 在 `MemoryStore.writeMemory` 檢查, 所以 MCP、檔案 API、zip 匯入都適用; 檔案 API 超過時回 413 `quota`。

migration 在部署前套用, 所以每個 migration 都必須和目前線上的程式相容。

## 2. 目錄結構

| 路徑 | 內容 |
|---|---|
| `src/index.ts` | Worker 進入點與路由 |
| `src/oauth.ts`、`src/auth.ts` | OAuth provider 設定; 身分解析 (`getUserId`)、本機 `DEV_AUTH` |
| `src/memory/` | 記憶檔格式 (`format.ts`)、秘密偵測 (`secrets.ts`)、路徑與 scope 規則 (`paths.ts`)、共用型別 (`types.ts`); 不依賴 Workers API |
| `src/store/` | D1 存取: 記憶 (`memories.ts`)、虛擬檔案系統 (`fs.ts`)、帳號與刪除 (`accounts.ts`)、用量上限 (`quota.ts`)、偏好 (`preferences.ts`) |
| `src/mcp/` | MCP 工具與 prompt (`server.ts`)、工具說明 (`descriptions.ts`)、模式說明與 instructions (`guidance.ts`) |
| `src/web/` | 網頁路由與頁面、檔案 API、`/edit`、`/settings`、GitHub/Google 登入、cookie/CSRF |
| `editor/` | 編輯器啟動腳本、內建擴充 (`extension/`)、Code-OSS 授權檔 (`licenses/`) |
| `assets/` | logo (`logo.svg` 原始檔、`logo-120.png`); `src/web/logo.ts` 是同一份 SVG 的複本 (由 `/favicon.svg` 提供, 單元測試確保一致) |
| `migrations/` | D1 migration |
| `plugin/cojad-cloud-memory/` | 自動載入 plugin; marketplace 清單在 `.claude-plugin/marketplace.json` |
| `scripts/build-edit.mjs` | 產生編輯器靜態檔到 `public/` |
| `scripts/deploy/` | 部署用: 建立/沿用 D1 與 KV、寫 Worker secrets、健康檢查、D1 備份 |
| `test/unit/` | 純函式單元測試 (Node) |
| `test/worker/` | 對本機 D1 的儲存層與工具測試 (wrangler `getPlatformProxy`) |
| `test/e2e/` | 啟動 `wrangler dev`, 用 MCP client、假的 GitHub/Google、Chromium 跑端對端 |
| `.github/workflows/` | CI、部署、回滾、備份 |

## 3. 本機開發

需求: Node 22。

```bash
npm ci
```

```bash
cp .dev.vars.example .dev.vars
```

```bash
npm run db:migrate:local
```

```bash
npm run dev
```

- `npm run dev` 會在 `http://localhost:8787` 起 `wrangler dev` (`--local-upstream` 讓自訂網域的 route 不干擾本機)。
- `.dev.vars` 的 `DEV_AUTH=1` 讓 `/mcp` 不需 token、以固定的測試使用者運作; 只在 Host 是 localhost / 127.0.0.1 / [::1] 且沒有 Authorization header 時生效, 正式環境絕對不要設。
- `.dev.vars` 裡的秘密都是假值, GitHub / Google 登入在本機不能用 (測試用假的 provider: `test/e2e/fake-provider.mjs`; 沒有密碼登入, 所以網頁要靠 e2e 或自己的 OAuth App 測)。
- 用 MCP client 連本機: `http://localhost:8787/mcp`。

### 測試

| 指令 | 內容 |
|---|---|
| `npm run typecheck` | Worker 與編輯器擴充的型別檢查 |
| `npm test` | 單元測試 (`test/unit/`) |
| `npm run test:worker` | 對本機 D1 的測試 (會先 `build:edit`) |
| `npm run test:e2e` | 端對端測試 (會先 `build:edit`; 使用 port 8911、8921–8923、8931、8933) |
| `node --test "plugin/cojad-cloud-memory/test/*.test.mjs"` | plugin 的 hook 腳本測試 (引號要保留) |

- Chromium 冒煙測試需要 Playwright; 沒裝時自動略過 (目前 CI 上會略過)。
- 推到任何分支都會跑 CI (`ci.yml`); 推到 `main` 會在測試通過後部署, 見 [`DEPLOY.md`](DEPLOY.md)。

### 修改時注意

- **工具說明是行為規則的主要載體**: 改 `src/mcp/descriptions.ts` / `guidance.ts` 時, 「何時存、不能存什麼、scope 規則」要維持在工具說明裡 (有些 client 不讀 server instructions)。
- **scope 規則有兩份**: `src/memory/paths.ts` 的 `normalizeScope` 與 plugin 的 `session-start.mjs` 是複製關係, 改一邊要同步另一邊。
- **plugin 更新**: 每次修改 plugin 都要提高 `plugin/cojad-cloud-memory/.claude-plugin/plugin.json` 的 `version`, 否則已安裝的使用者不會更新。
- **升級 Code-OSS**: `code-oss` 版本要和 `src/web/edit.ts` 的 `VSCODE_VERSION` 一致 (不一致時建置會失敗), 升級後要跑 Chromium 冒煙測試。
- **commit**: 依 `CLAUDE.md` 的 ship 規則與 commit 作者規則。
