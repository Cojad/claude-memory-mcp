/**
 * Web pages served by OAuthProvider's defaultHandler:
 *
 *   /login, /logout                   our own accounts (GitHub / Google sign-in; open registration)
 *   /auth/{github,google}/start       start an upstream login (GET; login mode)
 *   /auth/{github,google}/link        start an upstream login that links to the signed-in account (POST)
 *   /auth/{github,google}/callback    upstream redirect target
 *   /authorize                        MCP OAuth authorization: sign in, then consent, then completeAuthorization
 *   /account                          account page (linked methods, usage, admin user list)
 *   /account/delete                   permanently delete the account and all its data (POST)
 *   /edit, /edit/static/*             online editor (src/web/edit.ts; static files are Workers assets)
 *   /settings, /settings/import       memory mode, per-scope overrides, zip export / import (src/web/settings.ts)
 *   /api/fs/*, /api/export.zip, /api/import   file API of the editor (src/web/api.ts)
 *   /api/me, /api/preferences, /api/logout    account / mode / sign-out for the editor (src/web/api.ts)
 *   /health, /assets/style.css, /favicon.svg
 *   /tos (terms + privacy, public), /privacy and /terms redirect to its sections
 */
import { LOGO_SVG } from "./logo";
import { REPO_URL, legalPage } from "./legal";
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";
import {
  AccountError,
  deleteAccount,
  purgeHistory,
  resetMemories,
  linkIdentity,
  listIdentities,
  listUsers,
  signInOrSignUp,
  type ExternalProfile,
  type IdentityRow,
} from "../store/accounts";
import { formatBytes, getUsage, quotaFromEnv } from "../store/quota";
import { hmacSign, randomToken, signToken, timingSafeEqualStr, verifyToken } from "./crypto";
import { handleApi } from "./api";
import { editPage, serveSplitAsset, STATIC_PREFIX } from "./edit";
import { CSS, appNav, csrfField, html, message, type Raw } from "./html";
import {
  ConfigError,
  LOGIN_STATE_COOKIE,
  SESSION_COOKIE,
  checkCsrf,
  clearCookie,
  csrfToken,
  currentSession,
  htmlResponse,
  endSession,
  parseCookies,
  publicOrigin,
  redirect,
  safeNext,
  sessionSecret,
  setCookie,
  startSession,
  type CurrentSession,
} from "./http";
import { getSettings, postImport, postSettings } from "./settings";
import { UpstreamError, authorizeUrl, fetchProfile, isConfigured, type UpstreamProvider } from "./upstream";

/** The scope we grant to MCP clients (one scope: full access to the user's own memory). */
export const MCP_SCOPE = "memory";

const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", google: "Google" };

/** What the user must type to confirm the destructive /account actions. */
export const DELETE_CONFIRM_TEXT = "刪除帳號";
export const PURGE_CONFIRM_TEXT = "清除歷史";
export const RESET_CONFIRM_TEXT = "重置記憶";

function dangerForm(csrf: string, action: string, confirm: string, label: string): Raw {
  const id = `confirm-${action.split("/").pop()}`;
  return html`<form method="post" action="${action}">
    ${csrfField(csrf)}
    <label for="${id}">請輸入「${confirm}」確認</label>
    <input id="${id}" name="confirm" type="text" autocomplete="off" required>
    <button type="submit" class="danger">${label}</button>
  </form>`;
}

const LOGIN_STATE_TTL = 600;

interface LoginState {
  p: UpstreamProvider;
  state: string;
  verifier: string;
  nonce: string;
  next: string;
  mode: "login" | "link";
  uid?: string;
}

function upstreamRedirectUri(env: Env, p: UpstreamProvider): string {
  return `${publicOrigin(env)}/auth/${p}/callback`;
}

function errorPage(request: Request, title: string, text: string, status: number, headers?: Headers, back = "/login"): Response {
  return htmlResponse(
    request,
    title,
    html`<div class="card"><h1>${title}</h1><p>${text}</p><a class="btn alt" href="${back}">返回</a></div>`,
    { status, headers },
  );
}

async function formOf(request: Request): Promise<FormData | null> {
  const ct = request.headers.get("Content-Type") ?? "";
  if (!ct.startsWith("application/x-www-form-urlencoded") && !ct.startsWith("multipart/form-data")) return null;
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

function str(form: FormData, name: string): string {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
}

// ---------------------------------------------------------------------------
// Login

function loginPage(o: { next: string; env: Env; mcp: boolean }): Raw {
  const q = `?next=${encodeURIComponent(o.next)}`;
  const gh = isConfigured(o.env, "github");
  const gg = isConfigured(o.env, "google");
  return html`
<img class="brandlogo" src="/favicon.svg" alt="" width="64" height="64">
<h1>登入 Claude 記憶</h1>
${o.mcp ? html`<p class="muted">登入後, 會再請你確認是否允許應用程式存取你的記憶。</p>` : ""}
<div class="card">
  ${gh ? html`<a class="btn" href="/auth/github/start${q}">使用 GitHub 登入</a>` : ""}
  ${gg ? html`<a class="btn alt" href="/auth/google/start${q}">使用 Google 登入</a>` : ""}
  ${gh || gg ? "" : html`<p class="err" role="alert">目前沒有可用的登入方式 (伺服器尚未設定 GitHub / Google 登入)。</p>`}
  <p class="muted">第一次登入會自動建立帳號。不同的登入方式不會依 email 自動合併; 要用多種方式登入同一個帳號, 請登入後在帳號頁綁定。</p>
</div>
<p class="muted">實驗性的個人專案, 歡迎 <a href="${REPO_URL}">fork 後自架</a>。登入即表示同意<a href="/tos#terms">服務條款</a>與<a href="/tos#privacy">隱私權政策</a>。</p>`;
}

async function getLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get("next"));
  const s = await currentSession(request, env);
  if (s) return redirect(next);
  return htmlResponse(request, "登入", loginPage({ next, env, mcp: next.startsWith("/authorize") }));
}

async function postLogout(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403);
  const h = new Headers();
  await endSession(request, env, h);
  const next = safeNext(str(form, "next"), "");
  return redirect(next ? `/login?next=${encodeURIComponent(next)}` : "/login", h, 303);
}

// ---------------------------------------------------------------------------
// GitHub / Google

async function beginUpstream(env: Env, p: UpstreamProvider, next: string, mode: "login" | "link", uid?: string): Promise<Response> {
  const st: LoginState = { p, state: randomToken(24), verifier: randomToken(48), nonce: randomToken(24), next, mode, ...(uid ? { uid } : {}) };
  const h = new Headers();
  setCookie(h, LOGIN_STATE_COOKIE, await signToken(sessionSecret(env), "login-state", { ...st }, LOGIN_STATE_TTL), LOGIN_STATE_TTL);
  const to = await authorizeUrl(env, p, { redirectUri: upstreamRedirectUri(env, p), state: st.state, verifier: st.verifier, nonce: st.nonce });
  return redirect(to, h);
}

async function getUpstreamStart(request: Request, env: Env, p: UpstreamProvider): Promise<Response> {
  if (!isConfigured(env, p)) return errorPage(request, "無法使用", `${PROVIDER_LABEL[p]} 登入尚未設定。`, 503);
  const next = safeNext(new URL(request.url).searchParams.get("next"));
  return beginUpstream(env, p, next, "login");
}

async function postUpstreamLink(request: Request, env: Env, p: UpstreamProvider): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403, undefined, "/account");
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/account");
  if (!isConfigured(env, p)) return errorPage(request, "無法使用", `${PROVIDER_LABEL[p]} 登入尚未設定。`, 503, undefined, "/account");
  return beginUpstream(env, p, "/account", "link", s.user.id);
}

async function getUpstreamCallback(request: Request, env: Env, p: UpstreamProvider): Promise<Response> {
  const url = new URL(request.url);
  const h = new Headers();
  clearCookie(h, LOGIN_STATE_COOKIE);
  const st = await verifyToken<LoginState & { exp: number }>(sessionSecret(env), "login-state", parseCookies(request).get(LOGIN_STATE_COOKIE));
  const state = url.searchParams.get("state");
  if (!st || st.p !== p || !state || !timingSafeEqualStr(state, st.state)) {
    return errorPage(request, "登入請求無效", "登入請求已過期或不是從這個瀏覽器發出的, 請重新登入。", 400, h);
  }
  const back = st.mode === "link" ? "/account" : `/login?next=${encodeURIComponent(st.next)}`;
  if (url.searchParams.get("error")) return errorPage(request, "已取消", `${PROVIDER_LABEL[p]} 登入沒有完成。`, 400, h, back);
  const code = url.searchParams.get("code");
  if (!code) return errorPage(request, "登入失敗", "缺少授權碼。", 400, h, back);

  let profile: ExternalProfile;
  try {
    profile = await fetchProfile(env, p, { code, redirectUri: upstreamRedirectUri(env, p), verifier: st.verifier, nonce: st.nonce });
  } catch (e) {
    if (e instanceof UpstreamError) {
      console.warn(`upstream ${p} login failed: ${e.message}`);
      return errorPage(request, "登入失敗", `無法完成 ${PROVIDER_LABEL[p]} 登入: ${e.message}`, 502, h, back);
    }
    throw e;
  }

  if (st.mode === "link") {
    const s = await currentSession(request, env);
    if (!s || s.user.id !== st.uid) return errorPage(request, "請重新登入", "登入狀態已變更, 請重新登入後再綁定。", 400, h);
    try {
      await linkIdentity(env.DB, s.user.id, profile);
    } catch (e) {
      if (e instanceof AccountError) return redirect(`/account?err=${e.code}`, h, 303);
      throw e;
    }
    return redirect(`/account?ok=linked`, h, 303);
  }

  // Known identity → its account; unknown identity → a new account (open registration).
  let userId: string;
  try {
    ({ userId } = await signInOrSignUp(env.DB, profile, { adminLogin: env.ADMIN_GITHUB_LOGIN }));
  } catch (e) {
    if (e instanceof AccountError) return errorPage(request, "登入失敗", e.message, 409, h, back);
    throw e;
  }
  await startSession(env, h, userId, p);
  return redirect(st.next, h);
}

// ---------------------------------------------------------------------------
// MCP authorization (/authorize)

async function consentSecret(env: Env): Promise<string> {
  return hmacSign(sessionSecret(env), "consent-remember", "v1");
}

function authorizationFailure(request: Request, e: unknown): Response {
  if (e instanceof AuthorizationError && e.redirectTo) return redirect(e.redirectTo);
  if (e instanceof AuthorizationError) return errorPage(request, "授權請求無效", e.description || e.message, 400, undefined, "/account");
  if (e instanceof CimdFetchError) return errorPage(request, "無法驗證應用程式", "無法取得這個應用程式的設定 (client metadata document)。", 400, undefined, "/account");
  throw e;
}

async function getAuthorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  let areq;
  try {
    areq = await oauth.parseAuthRequest(request);
  } catch (e) {
    return authorizationFailure(request, e);
  }
  const url = new URL(request.url);
  const s = await currentSession(request, env);
  if (!s) return redirect(`/login?next=${encodeURIComponent(url.pathname + url.search)}`);

  const remember = { secret: await consentSecret(env), subject: s.user.id };
  try {
    if (await oauth.isConsentRemembered(request, areq, remember)) {
      const { redirectTo } = await oauth.completeAuthorization({
        request: areq,
        userId: s.user.id,
        metadata: {},
        scope: [MCP_SCOPE],
        props: { userId: s.user.id },
      });
      return redirect(redirectTo);
    }
    const details = await oauth.describeConsent(areq);
    const consent = await oauth.beginConsent(areq);
    const csrf = await csrfToken(request, env, consent.headers);
    const who = s.user.display_name ?? s.user.email ?? s.user.id;
    const body = html`
<h1>允許 ${details.clientName} 存取你的記憶?</h1>
<div class="card">
  <p>${details.clientDomain ? html`發行者: <strong>${details.clientDomain}</strong>` : html`<span class="muted">這個應用程式是自行註冊的, 名稱未經驗證。</span>`}</p>
  <p>授權完成後會轉回: <strong>${details.redirectHost}</strong></p>
  ${details.redirectIsLoopback ? html`<p class="warn">授權會送到你電腦上的程式 (localhost)。只有在你剛剛從該程式 (例如 Claude Code) 發起登入時才繼續。</p>` : ""}
  <p>應用程式將可以讀取、新增、修改與刪除你帳號 (<strong>${who}</strong>) 的所有記憶。</p>
  <form method="post" action="/authorize">
    ${csrfField(csrf)}
    <input type="hidden" name="handle" value="${consent.handle}">
    <label class="check"><input type="checkbox" name="remember" value="1" checked> 記住這個應用程式 (30 天內不再詢問)</label>
    <div class="row">
      <button type="submit" name="decision" value="deny" class="alt">拒絕</button>
      <button type="submit" name="decision" value="approve">允許</button>
    </div>
  </form>
</div>
<form method="post" action="/logout">
  ${csrfField(csrf)}
  <input type="hidden" name="next" value="${url.pathname + url.search}">
  <p class="muted">不是 ${who}? <button type="submit" class="alt">切換帳號</button></p>
</form>`;
    return htmlResponse(request, "授權應用程式", body, { headers: consent.headers });
  } catch (e) {
    return authorizationFailure(request, e);
  }
}

async function postAuthorize(request: Request, env: Env, oauth: OAuthHelpers): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請回到應用程式重新連線。", 403, undefined, "/account");
  const s = await currentSession(request, env);
  if (!s) return errorPage(request, "請先登入", "登入狀態已失效, 請回到應用程式重新連線。", 401);
  const handle = str(form, "handle");
  try {
    if (str(form, "decision") !== "approve") {
      const denied = await oauth.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const remember = str(form, "remember") === "1" ? { secret: await consentSecret(env), subject: s.user.id } : undefined;
    const approved = await oauth.approveConsent(request, handle, { scope: [MCP_SCOPE], ...(remember ? { remember } : {}) });
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: s.user.id,
      metadata: {},
      scope: [MCP_SCOPE],
      props: { userId: s.user.id },
    });
    return redirect(redirectTo, approved.headers);
  } catch (e) {
    return authorizationFailure(request, e);
  }
}

// ---------------------------------------------------------------------------
// Account

const ERR_TEXT: Record<string, string> = {
  identity_taken: "這個登入方式已經綁定到另一個帳號, 不會自動合併。",
  provider_already_linked: "這個帳號已經綁定了同類型的登入方式。",
};
const OK_TEXT: Record<string, string> = { linked: "已綁定新的登入方式。" };

async function accountPage(request: Request, env: Env, s: CurrentSession, o: { status?: number; error?: string; ok?: string } = {}): Promise<Response> {
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  const ids = await listIdentities(env.DB, s.user.id);
  const has = (p: string) => ids.some((i) => i.provider === p);
  const admin = s.user.role === "admin";
  const users = admin ? await listUsers(env.DB) : [];
  const usage = await getUsage(env.DB, s.user.id);
  const quota = quotaFromEnv(env);
  const linkButton = (p: UpstreamProvider) =>
    !has(p) && isConfigured(env, p)
      ? html`<form method="post" action="/auth/${p}/link">${csrfField(csrf)}<button type="submit" class="alt">綁定 ${PROVIDER_LABEL[p]}</button></form>`
      : "";
  const idRow = (i: IdentityRow) =>
    html`<tr><td>${PROVIDER_LABEL[i.provider] ?? i.provider}</td><td>${i.display ?? i.email ?? i.provider_subject}</td><td>${i.created_at.slice(0, 10)}</td></tr>`;

  const body = html`
${appNav(csrf, "account")}
<h1>帳號</h1>
${message({ error: o.error, ok: o.ok })}
<div class="card">
  <p><strong>${s.user.display_name ?? s.user.email ?? s.user.id}</strong> ${admin ? html`<span class="muted">(管理員)</span>` : ""}</p>
  <p class="muted">MCP 連線網址: <code>${env.MCP_RESOURCE}</code></p>
  <p class="muted">用量: ${usage.memories} / ${quota.maxMemories} 條記憶, ${formatBytes(usage.bytes)} / ${formatBytes(quota.maxBytes)} (不含 MEMORY.md 與版本紀錄)</p>
</div>
<h2>登入方式</h2>
<div class="card">
  <table><thead><tr><th>方式</th><th>帳號</th><th>綁定日期</th></tr></thead><tbody>${ids.map(idRow)}</tbody></table>
  ${linkButton("github")}${linkButton("google")}
  <p class="muted">綁定後, 用任何一種方式登入都會進到這個帳號。系統不會依 email 自動合併帳號。</p>
</div>
${
  admin
    ? html`
<h2>使用者</h2>
<div class="card">
  <table><thead><tr><th>名稱</th><th>角色</th><th>登入方式</th><th>建立</th></tr></thead><tbody>${users.map(
    (u) =>
      html`<tr><td>${u.display_name ?? u.email ?? u.id}</td><td>${u.role === "admin" ? "管理員" : "使用者"}</td><td>${(u.providers ?? "")
        .split(",")
        .filter(Boolean)
        .map((p) => PROVIDER_LABEL[p] ?? p)
        .join(", ")}</td><td>${u.created_at.slice(0, 10)}</td></tr>`,
  )}</tbody></table>
</div>`
    : ""
}
<h2 id="danger">危險操作</h2>
<p class="muted">以下操作都無法復原, 需要的話請先到<a href="/settings">設定頁</a>匯出 zip 備份。</p>
<div class="card" id="purge-history">
  <h3>清除全部歷史</h3>
  <p class="warn">清除後, 任何記憶都無法再還原到先前的版本。</p>
  <p>永久刪除所有記憶的版本紀錄, 以及已刪除 (forget) 的記憶與檔案。目前的記憶、索引與分工模式設定都保留不變。</p>
  ${dangerForm(csrf, "/account/purge-history", PURGE_CONFIRM_TEXT, "清除全部歷史")}
</div>
<div class="card" id="reset-memories">
  <h3>重置記憶</h3>
  <p class="warn">清空後無法復原。</p>
  <p>永久刪除這個帳號的全部記憶資料: 所有記憶 (含已刪除的)、版本紀錄、索引 (MEMORY.md) 與專案資料夾。帳號、登入方式、分工模式設定與已授權的應用程式都保留, connector 會繼續運作, 只是記憶變成空的。</p>
  ${dangerForm(csrf, "/account/reset-memories", RESET_CONFIRM_TEXT, "重置記憶")}
</div>
<div class="card" id="delete">
  <h3>刪除帳號</h3>
  <p class="warn">刪除後無法復原。</p>
  <p>會永久刪除這個帳號與它的所有資料: 所有記憶與版本紀錄 (包括已刪除記憶留下的版本)、資料夾、分工模式設定、綁定的登入方式、所有登入 session, 並撤銷所有已授權應用程式 (claude.ai、Claude Code 等) 的存取權。</p>
  ${admin ? html`<p class="muted">你是管理員: 刪除後網站暫時沒有管理員; 之後第一個以 <code>ADMIN_GITHUB_LOGIN</code> 設定的 GitHub 帳號登入的人會重新成為管理員。</p>` : ""}
  ${dangerForm(csrf, "/account/delete", DELETE_CONFIRM_TEXT, "永久刪除我的帳號")}
</div>`;
  return htmlResponse(request, "帳號", body, { status: o.status, headers: h, wide: true });
}

async function getAccount(request: Request, env: Env): Promise<Response> {
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/account");
  const url = new URL(request.url);
  const err = url.searchParams.get("err");
  const ok = url.searchParams.get("ok");
  return accountPage(request, env, s, { error: err ? (ERR_TEXT[err] ?? "操作失敗。") : undefined, ok: ok ? OK_TEXT[ok] : undefined });
}

/** CSRF + session + typed confirmation for the destructive /account actions. */
async function confirmedAction(request: Request, env: Env, confirm: string): Promise<{ s: CurrentSession } | { response: Response }> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return { response: errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403, undefined, "/account") };
  const s = await currentSession(request, env);
  if (!s) return { response: redirect("/login?next=/account", undefined, 303) };
  if (str(form, "confirm").trim() !== confirm) {
    return { response: await accountPage(request, env, s, { status: 400, error: `沒有執行: 請在確認欄輸入「${confirm}」。` }) };
  }
  return { s };
}

function resultPage(request: Request, title: string, lines: string[]): Response {
  return htmlResponse(
    request,
    title,
    html`<div class="card"><h1>${title}</h1><ul>${lines.map((l) => html`<li>${l}</li>`)}</ul>
<a class="btn alt" href="/account">回到帳號頁</a> <a class="btn alt" href="/edit">開啟線上編輯</a></div>`,
  );
}

async function postPurgeHistory(request: Request, env: Env): Promise<Response> {
  const c = await confirmedAction(request, env, PURGE_CONFIRM_TEXT);
  if ("response" in c) return c.response;
  const n = await purgeHistory(env.DB, c.s.user.id);
  return resultPage(request, "已清除全部歷史", [`刪除了 ${n.versions} 個舊版本`, `刪除了 ${n.deletedFiles} 個已刪除的檔案`, "目前的記憶保持不變。"]);
}

async function postResetMemories(request: Request, env: Env): Promise<Response> {
  const c = await confirmedAction(request, env, RESET_CONFIRM_TEXT);
  if ("response" in c) return c.response;
  const n = await resetMemories(env.DB, c.s.user.id);
  return resultPage(request, "已重置記憶", [
    `刪除了 ${n.memories} 條記憶`,
    `刪除了 ${n.deletedFiles} 個已刪除的檔案`,
    `刪除了 ${n.versions} 個舊版本`,
    "帳號、登入方式、分工模式與已授權的應用程式都保留。",
  ]);
}

async function postDeleteAccount(request: Request, env: Env): Promise<Response> {
  const c = await confirmedAction(request, env, DELETE_CONFIRM_TEXT);
  if ("response" in c) return c.response;
  const s = c.s;
  const oauth = env.OAUTH_PROVIDER;
  if (!oauth) throw new Error("OAUTH_PROVIDER helpers missing");
  await deleteAccount(env.DB, oauth, s.user.id);
  const h = new Headers();
  clearCookie(h, SESSION_COOKIE);
  return htmlResponse(
    request,
    "帳號已刪除",
    html`<img class="brandlogo" src="/favicon.svg" alt="" width="64" height="64">
<div class="card"><h1>帳號已刪除</h1>
<p>你的帳號與所有資料已永久刪除, 已授權的應用程式也無法再存取。</p>
<p class="muted">如果 claude.ai 或 Claude Code 裡還有這個 connector, 可以把它移除。</p>
<a class="btn alt" href="/login">回到登入頁</a></div>`,
    { headers: h },
  );
}

// ---------------------------------------------------------------------------

export async function handleWeb(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const m = request.method;

  if (path === "/health" && m === "GET") return Response.json({ ok: true });
  if ((path === "/favicon.svg" || path === "/assets/logo.svg") && m === "GET") {
    return new Response(LOGO_SVG, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" } });
  }
  if (path === "/favicon.ico" && m === "GET") return Response.redirect(new URL("/favicon.svg", request.url).toString(), 301);
  if (path === "/assets/style.css" && m === "GET") {
    return new Response(CSS, { headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" } });
  }

  try {
    return await route(request, env, path, m);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message);
      return errorPage(request, "伺服器設定錯誤", "伺服器尚未完成設定, 請聯絡管理員。", 500);
    }
    throw e;
  }
}

const API_PATHS = new Set(["/api/export.zip", "/api/import", "/api/me", "/api/preferences", "/api/logout"]);

async function route(request: Request, env: Env, path: string, m: string): Promise<Response> {
  {
    if (path === "/tos" && (m === "GET" || m === "HEAD")) return htmlResponse(request, "服務條款與隱私權政策", legalPage(), { index: true });
    if ((path === "/privacy" || path === "/terms") && m === "GET") return redirect(path === "/privacy" ? "/tos#privacy" : "/tos#terms", new Headers(), 301);
    if (path === "/" && m === "GET") return redirect((await currentSession(request, env)) ? "/edit" : "/login");
    if (path === "/edit" || path === "/edit/") {
      if (m !== "GET" && m !== "HEAD") return notAllowed();
      const s = await currentSession(request, env);
      return s ? editPage(request, s) : redirect("/login?next=/edit");
    }
    if (path.startsWith(STATIC_PREFIX) && (m === "GET" || m === "HEAD")) {
      const r = await serveSplitAsset(request, env, path);
      if (r) return r;
    }
    if (API_PATHS.has(path) || path.startsWith("/api/fs/")) return handleApi(request, env, path, m);
    if (path === "/settings") return m === "POST" ? postSettings(request, env, await formOf(request)) : m === "GET" ? getSettings(request, env) : notAllowed();
    if (path === "/settings/import" && m === "POST") return postImport(request, env);
    if (path === "/login") return m === "GET" || m === "HEAD" ? getLogin(request, env) : notAllowed();
    if (path === "/logout" && m === "POST") return postLogout(request, env);
    if (path === "/account" && m === "GET") return getAccount(request, env);
    if (path === "/account/delete") return m === "POST" ? postDeleteAccount(request, env) : notAllowed();
    if (path === "/account/purge-history") return m === "POST" ? postPurgeHistory(request, env) : notAllowed();
    if (path === "/account/reset-memories") return m === "POST" ? postResetMemories(request, env) : notAllowed();

    const up = /^\/auth\/(github|google)\/(start|link|callback)$/.exec(path);
    if (up) {
      const p = up[1] as UpstreamProvider;
      if (up[2] === "start" && m === "GET") return getUpstreamStart(request, env, p);
      if (up[2] === "link" && m === "POST") return postUpstreamLink(request, env, p);
      if (up[2] === "callback" && m === "GET") return getUpstreamCallback(request, env, p);
      return notAllowed();
    }

    if (path === "/authorize") {
      const oauth = env.OAUTH_PROVIDER;
      if (!oauth) throw new Error("OAUTH_PROVIDER helpers missing");
      if (m === "GET") return getAuthorize(request, env, oauth);
      if (m === "POST") return postAuthorize(request, env, oauth);
      return notAllowed();
    }
  }

  return new Response("Not Found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function notAllowed(): Response {
  return new Response("Method Not Allowed", { status: 405 });
}

