/**
 * Web pages served by OAuthProvider's defaultHandler:
 *
 *   /login, /signup, /logout          our own accounts (password / GitHub / Google)
 *   /auth/{github,google}/start       start an upstream login (GET; login mode)
 *   /auth/{github,google}/link        start an upstream login that links to the signed-in account (POST)
 *   /auth/{github,google}/callback    upstream redirect target
 *   /authorize                        MCP OAuth authorization: sign in, then consent, then completeAuthorization
 *   /account                          minimal account page (linked methods, password, admin invites/users)
 *   /edit, /edit/static/*             online editor (src/web/edit.ts; static files are Workers assets)
 *   /settings, /settings/import       memory mode, per-scope overrides, zip export / import (src/web/settings.ts)
 *   /api/fs/*, /api/export.zip, /api/import   file API of the editor (src/web/api.ts)
 *   /api/me, /api/preferences, /api/logout    account / mode / sign-out for the editor (src/web/api.ts)
 *   /health, /assets/style.css, /favicon.svg
 *   /tos (terms + privacy, public), /privacy and /terms redirect to its sections
 */
import { LOGO_SVG } from "./logo";
import { legalPage } from "./legal";
import { AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";
import {
  AccountError,
  clearLoginFailures,
  createInvite,
  findIdentity,
  linkIdentity,
  listIdentities,
  listInvites,
  listUsers,
  maybeBootstrapAdmin,
  recordLoginFailure,
  setPassword,
  signUpWithInvite,
  throttleWait,
  touchIdentity,
  type ExternalProfile,
  type IdentityRow,
} from "../store/accounts";
import {
  burnPasswordTime,
  hmacSign,
  isPlausibleEmail,
  normalizeEmail,
  passwordProblem,
  randomToken,
  signToken,
  timingSafeEqualStr,
  verifyPassword,
  verifyToken,
} from "./crypto";
import { handleApi } from "./api";
import { editPage, serveSplitAsset, STATIC_PREFIX } from "./edit";
import { CSS, appNav, csrfField, html, message, type Raw } from "./html";
import {
  ConfigError,
  LOGIN_STATE_COOKIE,
  SIGNUP_COOKIE,
  checkCsrf,
  clearCookie,
  clientIp,
  csrfToken,
  currentSession,
  endSession,
  htmlResponse,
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

const PROVIDER_LABEL: Record<string, string> = { password: "Email + 密碼", github: "GitHub", google: "Google" };

const LOGIN_STATE_TTL = 600;
const SIGNUP_TTL = 900;

interface LoginState {
  p: UpstreamProvider;
  state: string;
  verifier: string;
  nonce: string;
  next: string;
  mode: "login" | "link";
  uid?: string;
}

interface PendingSignup {
  profile: ExternalProfile;
  next: string;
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
// Pages

function loginPage(o: { csrf: string; next: string; error?: string; email?: string; env: Env; mcp: boolean }): Raw {
  const q = `?next=${encodeURIComponent(o.next)}`;
  const gh = isConfigured(o.env, "github");
  const gg = isConfigured(o.env, "google");
  return html`
<img class="brandlogo" src="/favicon.svg" alt="" width="64" height="64">
<h1>登入 Claude 記憶</h1>
${o.mcp ? html`<p class="muted">登入後, 會再請你確認是否允許應用程式存取你的記憶。</p>` : ""}
<div class="card">
  ${message({ error: o.error })}
  <form method="post" action="/login">
    ${csrfField(o.csrf)}
    <input type="hidden" name="next" value="${o.next}">
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required value="${o.email ?? ""}">
    <label for="password">密碼</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">登入</button>
  </form>
  ${gh || gg ? html`<div class="sep">或</div>` : ""}
  ${gh ? html`<a class="btn alt" href="/auth/github/start${q}">使用 GitHub 登入</a>` : ""}
  ${gg ? html`<a class="btn alt" href="/auth/google/start${q}">使用 Google 登入</a>` : ""}
</div>
<p class="muted">還沒有帳號? 需要管理員給的邀請碼: <a href="/signup${q}">用邀請碼註冊</a>。<br>
忘記密碼: 用已綁定的 GitHub / Google 登入後, 在帳號頁重設密碼。</p>
<p class="muted"><a href="/tos#terms">服務條款</a> · <a href="/tos#privacy">隱私權政策</a></p>`;
}

function signupPage(o: { csrf: string; next: string; error?: string; pending: PendingSignup | null; email?: string }): Raw {
  if (o.pending) {
    const p = o.pending.profile;
    return html`
<h1>建立帳號</h1>
<div class="card">
  <p>你用 <strong>${PROVIDER_LABEL[p.provider]}</strong> 帳號 <strong>${p.display ?? p.email ?? p.subject}</strong> 登入, 但它還沒有對應的帳號。</p>
  <p class="muted">本服務採邀請制。輸入管理員給你的邀請碼, 就會用這個登入方式建立新帳號 (不會依 email 合併既有帳號; 已有帳號請先登入, 再到帳號頁綁定)。</p>
  ${message({ error: o.error })}
  <form method="post" action="/signup">
    ${csrfField(o.csrf)}
    <input type="hidden" name="kind" value="oauth">
    <label for="invite">邀請碼</label>
    <input id="invite" name="invite" type="text" autocomplete="off" required>
    <button type="submit">建立帳號</button>
  </form>
  <a class="btn alt" href="/login?next=${encodeURIComponent(o.next)}">取消</a>
</div>`;
  }
  return html`
<h1>用邀請碼註冊</h1>
<div class="card">
  ${message({ error: o.error })}
  <form method="post" action="/signup">
    ${csrfField(o.csrf)}
    <input type="hidden" name="kind" value="password">
    <input type="hidden" name="next" value="${o.next}">
    <label for="invite">邀請碼</label>
    <input id="invite" name="invite" type="text" autocomplete="off" required>
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required value="${o.email ?? ""}">
    <label for="password">密碼 (至少 10 個字元)</label>
    <input id="password" name="password" type="password" autocomplete="new-password" required minlength="10">
    <label for="password2">再輸入一次密碼</label>
    <input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
    <button type="submit">註冊</button>
  </form>
</div>
<p class="muted">也可以先在<a href="/login?next=${encodeURIComponent(o.next)}">登入頁</a>用 GitHub 或 Google 登入, 系統會再請你輸入邀請碼。</p>`;
}

// ---------------------------------------------------------------------------
// Password login / signup

async function getLogin(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const next = safeNext(url.searchParams.get("next"));
  const s = await currentSession(request, env);
  if (s) return redirect(next);
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  return htmlResponse(request, "登入", loginPage({ csrf, next, env, mcp: next.startsWith("/authorize") }), { headers: h });
}

async function postLogin(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403);
  const next = safeNext(str(form, "next"));
  const email = normalizeEmail(str(form, "email"));
  const password = str(form, "password");
  const ip = clientIp(request);
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  const fail = (error: string, status: number) =>
    htmlResponse(request, "登入", loginPage({ csrf, next, env, error, email, mcp: next.startsWith("/authorize") }), { status, headers: h });

  if (!email || !password || password.length > 1024) return fail("請輸入 email 和密碼。", 400);
  const wait = await throttleWait(env.DB, email, ip);
  if (wait > 0) return fail(`登入失敗次數過多, 請 ${Math.ceil(wait / 60000)} 分鐘後再試。`, 429);

  const ident = await findIdentity(env.DB, "password", email);
  let ok = false;
  if (ident?.password_hash && ident.salt && ident.iterations) {
    ok = await verifyPassword(password, { hash: ident.password_hash, salt: ident.salt, iterations: ident.iterations });
  } else {
    await burnPasswordTime(password);
  }
  if (!ok || !ident) {
    await recordLoginFailure(env.DB, email, ip);
    return fail("Email 或密碼錯誤。", 401);
  }
  await clearLoginFailures(env.DB, email, ip);
  await touchIdentity(env.DB, ident.id);
  const out = new Headers();
  await startSession(env, out, ident.user_id, "password");
  return redirect(next, out);
}

async function getSignup(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const pending = await verifyToken<PendingSignup & { exp: number }>(sessionSecret(env), "signup", parseCookies(request).get(SIGNUP_COOKIE));
  const next = pending ? pending.next : safeNext(url.searchParams.get("next"));
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  return htmlResponse(request, "註冊", signupPage({ csrf, next, pending }), { headers: h });
}

async function postSignup(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403);
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  const invite = str(form, "invite").trim();

  if (str(form, "kind") === "oauth") {
    const pending = await verifyToken<PendingSignup & { exp: number }>(sessionSecret(env), "signup", parseCookies(request).get(SIGNUP_COOKIE));
    if (!pending) return errorPage(request, "登入已過期", "請重新用 GitHub / Google 登入。", 400);
    const fail = (error: string, status: number) => htmlResponse(request, "建立帳號", signupPage({ csrf, next: pending.next, pending, error }), { status, headers: h });
    if (!invite) return fail("請輸入邀請碼。", 400);
    try {
      const userId = await signUpWithInvite(env.DB, invite, pending.profile);
      const out = new Headers();
      clearCookie(out, SIGNUP_COOKIE);
      await startSession(env, out, userId, pending.profile.provider);
      return redirect(safeNext(pending.next), out);
    } catch (e) {
      if (e instanceof AccountError) return fail(e.message, 400);
      throw e;
    }
  }

  const next = safeNext(str(form, "next"));
  const email = normalizeEmail(str(form, "email"));
  const password = str(form, "password");
  const fail = (error: string, status: number) => htmlResponse(request, "註冊", signupPage({ csrf, next, pending: null, error, email }), { status, headers: h });
  if (!invite) return fail("請輸入邀請碼。", 400);
  if (!isPlausibleEmail(email)) return fail("Email 格式不正確。", 400);
  const problem = passwordProblem(password);
  if (problem) return fail(problem, 400);
  if (password !== str(form, "password2")) return fail("兩次輸入的密碼不一樣。", 400);
  try {
    const userId = await signUpWithInvite(env.DB, invite, { provider: "password", subject: email, email, name: email }, { password });
    const out = new Headers();
    await startSession(env, out, userId, "password");
    return redirect(next, out);
  } catch (e) {
    if (e instanceof AccountError) return fail(e.message, 400);
    throw e;
  }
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

  const ident = await findIdentity(env.DB, p, profile.subject);
  if (ident) {
    await touchIdentity(env.DB, ident.id);
    await startSession(env, h, ident.user_id, p);
    return redirect(st.next, h);
  }
  const adminId = await maybeBootstrapAdmin(env.DB, profile, env.ADMIN_GITHUB_LOGIN);
  if (adminId) {
    await startSession(env, h, adminId, p);
    return redirect(st.next, h);
  }
  // Unknown identity: ask for an invite code before creating anything.
  setCookie(h, SIGNUP_COOKIE, await signToken(sessionSecret(env), "signup", { profile, next: st.next } as Record<string, unknown>, SIGNUP_TTL), SIGNUP_TTL);
  return redirect("/signup", h);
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
  email_taken: "這個 email 已經被另一個帳號用於密碼登入。",
};
const OK_TEXT: Record<string, string> = { linked: "已綁定新的登入方式。", password: "密碼已更新。" };

async function accountPage(
  request: Request,
  env: Env,
  s: CurrentSession,
  o: { status?: number; error?: string; ok?: string; newInvite?: { code: string; expiresAt: string } } = {},
): Promise<Response> {
  const h = new Headers();
  const csrf = await csrfToken(request, env, h);
  const ids = await listIdentities(env.DB, s.user.id);
  const has = (p: string) => ids.some((i) => i.provider === p);
  const pw = ids.find((i) => i.provider === "password");
  const needCurrent = !!pw && s.method === "password";
  const admin = s.user.role === "admin";
  const users = admin ? await listUsers(env.DB) : [];
  const invites = admin ? await listInvites(env.DB) : [];
  const now = Date.now();
  const linkButton = (p: UpstreamProvider) =>
    !has(p) && isConfigured(env, p)
      ? html`<form method="post" action="/auth/${p}/link">${csrfField(csrf)}<button type="submit" class="alt">綁定 ${PROVIDER_LABEL[p]}</button></form>`
      : "";
  const idRow = (i: IdentityRow) =>
    html`<tr><td>${PROVIDER_LABEL[i.provider]}</td><td>${i.display ?? i.email ?? i.provider_subject}</td><td>${i.created_at.slice(0, 10)}</td></tr>`;

  const body = html`
${appNav(csrf, "account")}
<h1>帳號</h1>
${message({ error: o.error, ok: o.ok })}
<div class="card">
  <p><strong>${s.user.display_name ?? s.user.email ?? s.user.id}</strong> ${admin ? html`<span class="muted">(管理員)</span>` : ""}</p>
  <p class="muted">MCP 連線網址: <code>${env.MCP_RESOURCE}</code></p>
</div>
<h2>登入方式</h2>
<div class="card">
  <table><thead><tr><th>方式</th><th>帳號</th><th>綁定日期</th></tr></thead><tbody>${ids.map(idRow)}</tbody></table>
  ${linkButton("github")}${linkButton("google")}
</div>
<h2>${pw ? "變更密碼" : "設定密碼登入"}</h2>
<div class="card">
  <form method="post" action="/account/password">
    ${csrfField(csrf)}
    ${pw ? html`<p class="muted">登入帳號: ${pw.email ?? pw.provider_subject}</p>` : html`<label for="email">Email (作為登入帳號)</label><input id="email" name="email" type="email" autocomplete="username" required value="${s.user.email ?? ""}">`}
    ${needCurrent ? html`<label for="current">目前的密碼</label><input id="current" name="current" type="password" autocomplete="current-password" required>` : ""}
    <label for="password">新密碼 (至少 10 個字元)</label>
    <input id="password" name="password" type="password" autocomplete="new-password" required minlength="10">
    <label for="password2">再輸入一次新密碼</label>
    <input id="password2" name="password2" type="password" autocomplete="new-password" required minlength="10">
    <button type="submit">${pw ? "變更密碼" : "設定密碼"}</button>
  </form>
</div>
${
  admin
    ? html`
<h2>邀請碼</h2>
<div class="card">
  ${o.newInvite ? html`<p class="ok">新的邀請碼 (只顯示這一次, 7 天內有效, 可使用一次):</p><code class="code">${o.newInvite.code}</code>` : ""}
  <form method="post" action="/account/invites">${csrfField(csrf)}<button type="submit">產生邀請碼</button></form>
  ${invites.length ? html`<table><thead><tr><th>建立</th><th>到期</th><th>狀態</th></tr></thead><tbody>${invites.map(
    (i) =>
      html`<tr><td>${i.created_at.slice(0, 16).replace("T", " ")}</td><td>${i.expires_at.slice(0, 10)}</td><td>${
        i.used_by ? `已使用 ${String(i.used_at ?? "").slice(0, 10)}` : Date.parse(i.expires_at) <= now ? "已過期" : "未使用"
      }</td></tr>`,
  )}</tbody></table>` : ""}
</div>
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
}`;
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

async function postPassword(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403, undefined, "/account");
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/account", undefined, 303);
  const ids = await listIdentities(env.DB, s.user.id);
  const pw = ids.find((i) => i.provider === "password");
  const fail = (error: string, status = 400) => accountPage(request, env, s, { error, status });

  const password = str(form, "password");
  const problem = passwordProblem(password);
  if (problem) return fail(problem);
  if (password !== str(form, "password2")) return fail("兩次輸入的密碼不一樣。");

  // A session that was established with the password must prove the current one;
  // a session from a linked GitHub/Google login may reset it (the "forgot password" path).
  if (pw && s.method === "password") {
    const email = pw.provider_subject;
    const ip = clientIp(request);
    if ((await throttleWait(env.DB, email, ip)) > 0) return fail("嘗試次數過多, 請稍後再試。", 429);
    const ok = !!(pw.password_hash && pw.salt && pw.iterations) &&
      (await verifyPassword(str(form, "current"), { hash: pw.password_hash!, salt: pw.salt!, iterations: pw.iterations! }));
    if (!ok) {
      await recordLoginFailure(env.DB, email, ip);
      return fail("目前的密碼不正確。", 401);
    }
  }
  let email: string | null = null;
  if (!pw) {
    email = normalizeEmail(str(form, "email"));
    if (!isPlausibleEmail(email)) return fail("Email 格式不正確。");
  }
  try {
    await setPassword(env.DB, s.user.id, password, email);
  } catch (e) {
    if (e instanceof AccountError) return fail(e.message);
    throw e;
  }
  return redirect("/account?ok=password", undefined, 303);
}

async function postInvite(request: Request, env: Env): Promise<Response> {
  const form = await formOf(request);
  if (!form || !(await checkCsrf(request, env, form))) return errorPage(request, "表單已過期", "請重新整理頁面後再試一次。", 403, undefined, "/account");
  const s = await currentSession(request, env);
  if (!s) return redirect("/login?next=/account", undefined, 303);
  if (s.user.role !== "admin") return errorPage(request, "沒有權限", "只有管理員可以產生邀請碼。", 403, undefined, "/account");
  const inv = await createInvite(env.DB, s.user.id);
  return accountPage(request, env, s, { newInvite: inv });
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
    if (path === "/login") return m === "POST" ? postLogin(request, env) : m === "GET" ? getLogin(request, env) : notAllowed();
    if (path === "/signup") return m === "POST" ? postSignup(request, env) : m === "GET" ? getSignup(request, env) : notAllowed();
    if (path === "/logout" && m === "POST") return postLogout(request, env);
    if (path === "/account" && m === "GET") return getAccount(request, env);
    if (path === "/account/password" && m === "POST") return postPassword(request, env);
    if (path === "/account/invites" && m === "POST") return postInvite(request, env);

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

