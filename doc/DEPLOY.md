# 部署與維運

部署一律走 GitHub Actions, 不在雲端 Claude session 或本機直接 `wrangler deploy` (原因見 `background.md` 第 3 節)。

## 1. Workflow 一覽

| 檔案 | 觸發 | 做什麼 |
|---|---|---|
| `.github/workflows/ci.yml` | 每個 branch 的 push、pull request; 也被 deploy 呼叫 | Node 22, `npm ci` → typecheck → `npm test` → `npm run test:worker` → `npm run test:e2e` |
| `.github/workflows/deploy.yml` | push 到 `main`、手動 (workflow_dispatch) | 見下 |
| `.github/workflows/rollback.yml` | 手動 | 把線上流量切回先前的 Worker 版本 |
| `.github/workflows/backup.yml` | 手動、每週一 19:23 UTC | 匯出 D1, 存成 Actions artifact (保留 30 天) |

`deploy.yml` 的步驟:

1. **preflight** (與測試平行): 檢查 repo secrets 是否都有設定, 缺的會列出名稱後失敗 (不印出值)。
2. **test**: 呼叫 `ci.yml`, 全部通過才往下。
3. **deploy** (`concurrency: deploy-production`, 同時只跑一個, 後來的排隊不取消):
   1. `scripts/deploy/ensure-resources.mjs`: 用 Cloudflare API 依名稱找 D1 `claude-memory` 與 KV `claude-memory-oauth`, 沒有就建立, 再把真正的 id 寫進 CI 工作目錄裡的 `wrangler.jsonc` (不 commit)。重跑不會重複建立。
   2. `wrangler d1 migrations apply DB --remote`: 先套 migration 再部署新程式碼, 所以 migration 要向下相容 (只加欄位/表, 不刪改舊程式還在用的東西)。
   3. `scripts/deploy/write-secrets.mjs` 把三個 Worker secret 寫成 JSON 暫存檔 (權限 600, 步驟結束即刪除), `wrangler deploy --secrets-file` 讓程式碼與 secret 在同一個版本一起生效。版本會標上 commit 短 sha (`--tag`) 與 run id (`--message`), 回滾時好辨認。
   4. `scripts/deploy/health-check.mjs`: 輪詢 `https://memory.cojad.com/health` 與 workers.dev 網址, 都要回 `{"ok":true}`, 且不帶 token 的 `/mcp` 要回 401。第一次掛 Custom Domain 時憑證可能要幾分鐘, 最多等 15 分鐘。結果表格寫在該次 run 的 Summary。

### 線上編輯器的靜態檔

`/edit` 的 VS Code (Code-OSS web) 靜態檔不進 git: `scripts/build-edit.mjs` (`npm run build:edit`) 從 `node_modules/code-oss` 產生 `public/` (約 2,100 個檔、140 MiB, 最大單檔 16 MiB; Workers 上限 25 MiB/檔、免費方案 20,000 檔)。`wrangler.jsonc` 的 `"build"` 讓 `wrangler deploy` 與 `wrangler dev` 自動先跑它, 所以 deploy workflow 不需要額外步驟; `npm run test:worker` / `test:e2e` 也會先跑 (npm `pre` script)。內容沒變時會直接略過 (`public/.stamp`)。第一次部署要上傳全部靜態檔, 之後只上傳有變的。

升級 VS Code: 同時改 `package.json` 的 `code-oss` 版本與 `src/web/edit.ts` 的 `VSCODE_VERSION` (不一致時建置會失敗), 跑 `npm run test:e2e` (含 Chromium 煙霧測試) 確認。

## 2. 需要的 repo secrets

在 GitHub repo → Settings → Secrets and variables → Actions 設定 (不要貼進對話):

| repo secret | 寫進 Worker 的名稱 | 說明 |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | (不寫進 Worker) | 部署用 |
| `GH_OAUTH_CLIENT_SECRET` | `GITHUB_CLIENT_SECRET` | GitHub OAuth App 的 client secret |
| `GOOGLE_OAUTH_CLIENT_SECRET` | `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `SESSION_SECRET` | `SESSION_SECRET` | `openssl rand -hex 32` 產生 |

對應表在 `scripts/deploy/write-secrets.mjs` 的 `SECRET_MAP`。`CLOUDFLARE_ACCOUNT_ID` 不是秘密, 直接寫在 workflow 與 `wrangler.jsonc`。

Cloudflare API token 權限 (只限這個帳號):
- Account: **Workers Scripts: Edit**、**D1: Edit**、**Workers KV Storage: Edit**
- Zone `cojad.com`: **Workers Routes: Edit** (Custom Domain 需要)
- 如果部署在 Custom Domain 步驟出現權限錯誤, 再加 Zone `cojad.com`: **DNS: Edit** 與 **Zone: Read**。

注意: 從 CI 部署時 wrangler 會直接覆寫 `memory.cojad.com` 既有的 DNS 紀錄 (非互動模式), 這個主機名稱不要拿去做別的用途。

## 3. 第一次部署

第一次 push 到 `main` 時會自動: 建立 D1 `claude-memory`、建立 KV `claude-memory-oauth`、套用所有 migration、建立 Worker 與 Custom Domain `memory.cojad.com`。workers.dev 網址暫時保留 (`wrangler.jsonc` 的 `"workers_dev": true`; 有設 routes 時 wrangler 預設會關掉 workers.dev, 所以要明寫)。前提: 帳號已經有 workers.dev 子網域 (Cloudflare 後台 Workers 頁面第一次進入時會建立), 否則部署會停在「需要註冊 workers.dev 子網域」。

## 4. 回滾

- **只回滾 Worker 程式碼 (最快)**: Actions → Rollback → Run workflow。
  - `version_id` 留空 = 回到前一個版本; 不確定要哪個版本, 先勾 `list_only` 跑一次, 看 log 裡的 `wrangler versions list` (每個版本有 commit sha tag)。
  - 回滾的是該版本的程式碼、bindings 與當時的 secrets; **D1 資料與 migration 不會回滾**。
  - 下一次 push 到 `main` 會再部署 `main`, 所以之後要把壞掉的 commit revert 掉。
- **重新部署舊的 commit**: 在 `main` 上 `git revert <壞的 commit>` 後 push, 走正常的測試 + 部署流程。這是最乾淨的作法。
- **資料出錯**: 用 D1 Time Travel 回到某個時間點 (免費方案保留 7 天, 付費 30 天), 本機執行:
  `npx wrangler d1 time-travel restore claude-memory --timestamp=<ISO 時間或 unix 秒>`
  (需要本機登入 Cloudflare; 或照 rollback.yml 的樣子另寫一個手動 workflow)。

## 5. 備份 D1

建議兩層:
1. **D1 Time Travel** (內建、一直開著): 短期誤刪、誤改的主要還原手段, 見上。
2. **`backup.yml`** (每週 + 手動): 離開 Cloudflare 的備份, 存成 Actions artifact 30 天。

為什麼不是單純 `wrangler d1 export`: Cloudflare 文件寫明 D1 export 不支援含有 virtual table 的資料庫, 而我們的 `memory_fts` 是 FTS5 virtual table。文件說的是「資料庫含有 virtual table」就不支援, 所以不能指望 `--no-schema` / `--table` 繞過 (沒有線上資料庫可實測, 未驗證)。所以 `scripts/deploy/backup-d1.mjs` 依序:
- 先試 `wrangler d1 export --remote` → `d1-export.sql` (如果 Cloudflare 之後支援了, 這份可以直接 `wrangler d1 execute --file` 還原);
- 失敗就試 `--compatibility sqlite3_cli_only` → `d1-export-sqlite3.sql` (sqlite3 `.dump` 格式, 含 virtual table, 可以用本機 `sqlite3` 開, 但不能直接匯入 D1);
- 一定會做: 用 D1 query API 讀出 `sqlite_master` 與每個實體表的全部資料 → `tables.json`。這份失敗才算備份失敗。FTS5 表與它的 shadow table 不備份: `memory_fts` 是從 `files` / `memory_index` 衍生的索引, 還原後由應用程式重建。

匯出期間 D1 可能短暫無法服務查詢, 所以排在台灣時間週二凌晨。artifact 裡有密碼雜湊、session 等資料, 只有 repo 協作者能下載; repo 必須保持 private。

還原 (目前是手動): 從 `tables.json` 產生 INSERT 語句, 對新的空資料庫套完 migration 後匯入, 再重建 FTS 索引。需要時再補 `scripts/deploy/restore-d1.mjs`。

## 6. 從雲端 Claude session 看部署結果

雲端 session 只能用 repo 範圍的 REST API (不能用 `gh run` 等指令):

```bash
sha=$(git rev-parse HEAD)
# 各 job 狀態 (test / preflight / deploy ...)
gh api repos/Cojad/claude-memory-mcp/commits/$sha/check-runs \
  --jq '.check_runs[] | {name, status, conclusion, html_url}'
# workflow run 層級
gh api "repos/Cojad/claude-memory-mcp/actions/runs?head_sha=$sha" \
  --jq '.workflow_runs[] | {name, status, conclusion, id}'
# 某個 job 的 log (job id 取自 check-runs 的 id)
gh api repos/Cojad/claude-memory-mcp/actions/jobs/<job_id>/logs | tail -100
```

部署成功後也可以直接驗證 (雲端環境要把 `memory.cojad.com` 加進 allowed hosts; Node 要加 `NODE_USE_ENV_PROXY=1`):
`curl -s https://memory.cojad.com/health` 應回 `{"ok":true}`。
