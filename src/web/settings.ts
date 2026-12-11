/**
 * /settings — local-memory mode (doc/PLAN.md 6), per-scope overrides, zip export / import.
 *
 *   GET  /settings            page
 *   POST /settings            action=mode (mode) | action=override (scope, mode | "inherit")
 *   POST /settings/import     multipart: csrf, file (zip), overwrite=1 → report page
 */
import type { Env } from "../env";
import { FsError, MemoryFs, type ImportReport } from "../store/fs";
import { MemoryStore, StoreError, resolveScope } from "../store/memories";
import { MEMORY_MODES, getPreferences, setPreferences, type MemoryMode } from "../store/preferences";
import { quotaFromEnv } from "../store/quota";
import { MAX_IMPORT_BYTES, importSummary } from "./api";
import { appNav, csrfField, html, message, type Raw } from "./html";
import { checkCsrf, csrfToken, currentSession, htmlResponse, redirect, type CurrentSession } from "./http";

export const MODE_LABEL: Record<MemoryMode, string> = {
  split: "分工 (預設)",
  mcp_only: "只用雲端記憶",
  local_first: "本機為主",
};

const MODE_HELP: Record<MemoryMode, Raw> = {
  split: html`跨環境有用的 (偏好、工作習慣、專案決定) 存到這裡; 只跟這台電腦有關的 (本機路徑、本機工具設定) 存在本機 Claude Code 的自動記憶。`,
  mcp_only: html`全部存到這裡, 本機 Claude Code 不寫自動記憶。伺服器沒辦法改你電腦上的設定, 請自己在本機的 <code>~/.claude/settings.json</code> 加上 <code>"autoMemoryEnabled": false</code> (或在 Claude Code 裡用 <code>/memory</code> 關閉自動記憶), 免得兩邊各存一份。`,
  local_first: html`照原生方式寫本機自動記憶; 只有你明確說「存到雲端」, 或屬於使用者偏好與工作方式 (type user / feedback) 時, 才存到這裡。`,
};

const OK_TEXT: Record<string, string> = { mode: "已儲存預設模式。", override: "已更新專案覆寫。" };

function isMode(v: string): v is MemoryMode {
  return (MEMORY_MODES as readonly string[]).includes(v);
}

async function settingsPage(
  request: Request,
  env: Env,
  s: CurrentSession,
  o: { status?: number; error?: string; ok?: string; report?: ImportReport } = {},
): Promise<Response> {
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  const prefs = await getPreferences(env.DB, s.user.id);
  const scopes = (await new MemoryStore(env.DB, s.user.id).listScopes()).map((x) => x.scope).filter((x) => x !== "global");
  const overrides = Object.entries(prefs.scopeOverrides).sort(([a], [b]) => a.localeCompare(b));
  const modeOptions = (selected?: string) => MEMORY_MODES.map((m) => html`<option value="${m}"${m === selected ? html` selected` : ""}>${m} — ${MODE_LABEL[m]}</option>`);

  const statusLabel: Record<string, string> = { created: "新增", updated: "更新", unchanged: "未變更", skipped: "略過", conflict: "衝突", invalid: "無效" };
  const report = o.report
    ? html`
<div class="card" id="import-report">
  <p><strong>匯入結果:</strong> ${importSummary(o.report) || "zip 裡沒有記憶檔"}</p>
  <table><thead><tr><th>檔案</th><th>結果</th><th>說明</th></tr></thead><tbody>${o.report.results.map(
    (r) =>
      html`<tr><td>${r.path}</td><td class="${r.status === "invalid" || r.status === "conflict" ? "err" : r.status === "skipped" || r.status === "unchanged" ? "muted" : "ok"}">${statusLabel[r.status] ?? r.status}</td><td>${r.message ?? ""}${
        r.errors?.length ? html`<ul>${r.errors.map((e) => html`<li>${e.message}</li>`)}</ul>` : ""
      }</td></tr>`,
  )}</tbody></table>
</div>`
    : "";

  const body = html`
${appNav(csrf, "settings")}
<h1>設定</h1>
${message({ error: o.error, ok: o.ok })}
${report}
<h2 id="mode">本機記憶分工</h2>
<div class="card">
  <p class="muted">只影響<strong>本機的 Claude Code CLI</strong>。claude.ai 聊天與 Claude Code 雲端 session 沒有可保留的本機記憶, 一律存到這裡。Claude 每次開始工作呼叫 <code>get_index</code> 時, 會依這裡的設定收到對應的說明。</p>
  <form method="post" action="/settings">
    ${csrfField(csrf)}
    <input type="hidden" name="action" value="mode">
    <div class="modes">${MEMORY_MODES.map(
      (m) => html`<label class="check mode"><input type="radio" name="mode" value="${m}"${prefs.mode === m ? html` checked` : ""}>
        <span><strong>${m}</strong> — ${MODE_LABEL[m]}<br><span class="muted">${MODE_HELP[m]}</span></span></label>`,
    )}</div>
    <button type="submit">儲存預設模式</button>
  </form>
  ${prefs.updatedAt ? html`<p class="muted">上次修改: ${prefs.updatedAt.slice(0, 16).replace("T", " ")} (UTC)</p>` : ""}
</div>

<h2>個別專案覆寫</h2>
<div class="card">
  <p class="muted">某個專案 (scope = git remote 的 repo 名稱) 要用不同的模式時設定。也可以直接對 Claude 說, 例如「claude-memory-mcp 這個專案只用本機記憶」。</p>
  ${
    overrides.length
      ? html`<table><thead><tr><th>專案 (scope)</th><th>模式</th><th></th></tr></thead><tbody>${overrides.map(
          ([scope, mode]) => html`<tr><td><code>${scope}</code></td><td>${mode} — ${MODE_LABEL[mode]}</td><td>
            <form method="post" action="/settings">${csrfField(csrf)}<input type="hidden" name="action" value="override"><input type="hidden" name="scope" value="${scope}"><input type="hidden" name="mode" value="inherit"><button type="submit" class="alt small">移除</button></form></td></tr>`,
        )}</tbody></table>`
      : html`<p class="muted">目前沒有覆寫, 所有專案都用預設模式 (${prefs.mode})。</p>`
  }
  <form method="post" action="/settings">
    ${csrfField(csrf)}
    <input type="hidden" name="action" value="override">
    <label for="scope">專案 (scope)</label>
    <input id="scope" name="scope" type="text" list="scopes" required autocomplete="off" placeholder="例如 claude-memory-mcp">
    <datalist id="scopes">${scopes.map((x) => html`<option value="${x}">`)}</datalist>
    <label for="override-mode">模式</label>
    <select id="override-mode" name="mode">${modeOptions()}</select>
    <button type="submit">設定覆寫</button>
  </form>
</div>

<h2 id="import">匯出 / 匯入</h2>
<div class="card">
  <p>匯出整個記憶樹 (zip, 與本機相同的檔案格式)。解壓後的 <code>projects/&lt;scope&gt;/</code> 可以直接放進本機的 <code>~/.claude/projects/&lt;專案&gt;/memory/</code>。</p>
  <a class="btn alt" href="/api/export.zip" download>下載 zip</a>
  <form method="post" action="/settings/import" enctype="multipart/form-data">
    ${csrfField(csrf)}
    <label for="file">匯入 zip (內容為 <code>global/*.md</code>、<code>projects/&lt;scope&gt;/*.md</code>)</label>
    <input id="file" name="file" type="file" accept=".zip,application/zip" required>
    <label class="check"><input type="checkbox" name="overwrite" value="1"> 覆寫內容不同的同名記憶 (舊內容會留在版本紀錄)</label>
    <button type="submit">匯入</button>
  </form>
  <p class="muted">每個檔案都會驗證 (格式、秘密偵測)。不勾「覆寫」時, 已有不同內容的同名記憶會列為衝突, 不會被改掉。<code>MEMORY.md</code> 會略過, 由伺服器重新產生。</p>
</div>`;
  return htmlResponse(request, "設定", body, { status: o.status, headers: h, wide: true });
}

export async function getSettings(request: Request, env: Env): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/settings");
  const ok = new URL(request.url).searchParams.get("ok");
  return settingsPage(request, env, s, { ok: ok ? OK_TEXT[ok] : undefined });
}

export async function postSettings(request: Request, env: Env, form: FormData | null): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/settings", undefined, 303);
  if (!form || !(await checkCsrf(request, env, form))) return settingsPage(request, env, s, { status: 403, error: "表單已過期, 請再試一次。" });
  const action = form.get("action");
  const mode = String(form.get("mode") ?? "");
  if (action === "mode") {
    if (!isMode(mode)) return settingsPage(request, env, s, { status: 400, error: "請選擇一個模式。" });
    await setPreferences(env.DB, s.user.id, { mode });
    return redirect("/settings?ok=mode", undefined, 303);
  }
  if (action === "override") {
    if (!isMode(mode) && mode !== "inherit") return settingsPage(request, env, s, { status: 400, error: "請選擇一個模式。" });
    let scope: string;
    try {
      scope = resolveScope(String(form.get("scope") ?? ""));
    } catch (e) {
      if (e instanceof StoreError) return settingsPage(request, env, s, { status: 400, error: `專案名稱 (scope) 不正確: 請用 git remote 的 repo 名稱, 例如 claude-memory-mcp。` });
      throw e;
    }
    if (scope === "global") return settingsPage(request, env, s, { status: 400, error: "global 不是專案; 請改用上面的預設模式。" });
    await setPreferences(env.DB, s.user.id, { scopeOverrides: { [scope]: mode === "inherit" ? null : (mode as MemoryMode) } });
    return redirect("/settings?ok=override", undefined, 303);
  }
  return settingsPage(request, env, s, { status: 400, error: "未知的操作。" });
}

export async function postImport(request: Request, env: Env): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/settings", undefined, 303);
  if (Number(request.headers.get("Content-Length") ?? "0") > MAX_IMPORT_BYTES + 65536) {
    return settingsPage(request, env, s, { status: 413, error: `zip 檔不能超過 ${MAX_IMPORT_BYTES / 1024 / 1024} MB。` });
  }
  let form: FormData | null = null;
  if ((request.headers.get("Content-Type") ?? "").startsWith("multipart/form-data")) {
    try {
      form = await request.formData();
    } catch {
      form = null;
    }
  }
  if (!form || !(await checkCsrf(request, env, form))) return settingsPage(request, env, s, { status: 403, error: "表單已過期, 請再試一次。" });
  const file = form.get("file");
  if (!file || typeof file === "string") return settingsPage(request, env, s, { status: 400, error: "請選擇 zip 檔。" });
  if (file.size > MAX_IMPORT_BYTES) return settingsPage(request, env, s, { status: 413, error: `zip 檔不能超過 ${MAX_IMPORT_BYTES / 1024 / 1024} MB。` });
  try {
    const report = await new MemoryFs(env.DB, s.user.id, undefined, quotaFromEnv(env)).importZip(new Uint8Array(await file.arrayBuffer()), { overwrite: form.get("overwrite") === "1" });
    return settingsPage(request, env, s, { report });
  } catch (e) {
    if (e instanceof FsError) return settingsPage(request, env, s, { status: 422, error: e.message });
    throw e;
  }
}
