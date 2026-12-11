/** HTML rendering for the login / consent / account pages (Traditional Chinese, no frameworks). */

export function esc(v: unknown): string {
  return String(v ?? "").replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Tagged template that escapes interpolations unless they are `raw()` values. */
export class Raw {
  constructor(readonly html: string) {}
  toString(): string {
    return this.html;
  }
}
export const raw = (s: string): Raw => new Raw(s);

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0] ?? "";
  values.forEach((v, i) => {
    if (Array.isArray(v)) out += v.map((x) => (x instanceof Raw ? x.html : esc(x))).join("");
    else if (v instanceof Raw) out += v.html;
    else if (v === null || v === undefined || v === false) out += "";
    else out += esc(v);
    out += strings[i + 1] ?? "";
  });
  return new Raw(out);
}

export const CSS = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1d2330;--muted:#5d6675;--line:#d9dde3;--accent:#2f6fde;--accent-fg:#fff;--err:#b42318;--ok:#067647;--warn:#b54708}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--card:#1d2026;--fg:#e7e9ee;--muted:#9aa3b2;--line:#353a44;--accent:#5b8ff0;--err:#f97066;--ok:#47cd89;--warn:#fdb022}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI","PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif}
main{max-width:30rem;margin:0 auto;padding:2rem 1rem 3rem}
main.wide{max-width:46rem}
h1{font-size:1.4rem;margin:0 0 1rem}
h2{font-size:1.1rem;margin:1.5rem 0 .5rem}
h3{font-size:1rem;margin:0 0 .5rem}
h1 small{font-size:.6em;font-weight:500;color:var(--muted)}
.card li{margin:.3rem 0}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:1.25rem;margin:0 0 1rem}
label{display:block;font-weight:600;margin:.75rem 0 .25rem}
input[type=email],input[type=text]{width:100%;padding:.65rem .75rem;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
.check{display:flex;gap:.5rem;align-items:center;font-weight:normal}
button,.btn{display:block;width:100%;margin-top:1rem;padding:.7rem 1rem;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--accent-fg);font:inherit;font-weight:600;text-align:center;text-decoration:none;cursor:pointer}
.btn.alt,button.alt{background:transparent;color:var(--fg);border-color:var(--line)}
button.danger{background:var(--err);border-color:var(--err);color:#fff}
.row{display:flex;gap:.75rem}.row>*{flex:1}
.muted{color:var(--muted);font-size:.9rem}
.err{color:var(--err);font-weight:600}.ok{color:var(--ok);font-weight:600}.warn{color:var(--warn);font-weight:600}
.sep{display:flex;align-items:center;gap:.75rem;color:var(--muted);margin:1.25rem 0 .25rem;font-size:.9rem}
.sep:before,.sep:after{content:"";flex:1;border-top:1px solid var(--line)}
table{width:100%;border-collapse:collapse;font-size:.9rem}
th,td{text-align:left;padding:.4rem .3rem;border-bottom:1px solid var(--line);vertical-align:top;word-break:break-all}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:rgba(127,127,127,.15);padding:.1rem .3rem;border-radius:4px}
.code{display:block;font-size:1.05rem;padding:.6rem;margin:.5rem 0;user-select:all}
a{color:var(--accent)}
nav{display:flex;justify-content:space-between;align-items:center;margin-bottom:1rem}
nav form button{margin:0;padding:.35rem .8rem;width:auto}
nav.top{justify-content:flex-start;gap:1.1rem;flex-wrap:wrap;border-bottom:1px solid var(--line);padding-bottom:.6rem}
nav.top a{text-decoration:none;font-weight:600;color:var(--muted)}
nav.top .logo{display:block;border-radius:6px}
.brandlogo{display:block;margin:0 auto .8rem;border-radius:14px}
nav.top a[aria-current=page]{color:var(--fg)}
nav.top form{margin-left:auto}
select,input[type=file]{width:100%;padding:.55rem .6rem;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font:inherit}
select option{color:#1d2330}
.modes label.mode{align-items:flex-start;margin:.6rem 0}
.modes input{margin-top:.35rem}
button.small{margin:0;padding:.25rem .6rem;width:auto;font-size:.85rem}
td ul{margin:.2rem 0;padding-left:1.1rem}
`;

/** Headers for every HTML page. `frame-ancestors`/X-Frame-Options forbid framing. */
export function securityHeaders(h: Headers, https: boolean): Headers {
  h.set("Content-Type", "text/html; charset=utf-8");
  h.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  h.set("X-Frame-Options", "DENY");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Referrer-Policy", "no-referrer");
  h.set("Cache-Control", "no-store");
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  if (https) h.set("Strict-Transport-Security", "max-age=31536000");
  return h;
}

export function page(title: string, body: Raw, opts: { wide?: boolean; index?: boolean } = {}): string {
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${opts.index ? "" : raw('<meta name="robots" content="noindex">\n')}<title>${esc(title)} · Claude 記憶</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/style.css">
</head>
<body>
<main${opts.wide ? ' class="wide"' : ""}>
${body.html}
</main>
</body>
</html>`;
}

/** Navigation shown on every signed-in page. */
export function appNav(csrf: string, current: "edit" | "settings" | "account"): Raw {
  const link = (href: string, key: typeof current, label: string) =>
    html`<a href="${href}"${current === key ? raw(' aria-current="page"') : ""}>${label}</a>`;
  return html`<nav class="top"><img class="logo" src="/favicon.svg" alt="" width="28" height="28">${link("/edit", "edit", "線上編輯")}${link("/settings", "settings", "設定")}${link("/account", "account", "帳號")}
<form method="post" action="/logout">${csrfField(csrf)}<button type="submit" class="alt">登出</button></form></nav>`;
}

export function csrfField(token: string): Raw {
  return html`<input type="hidden" name="csrf" value="${token}">`;
}

export function message(msg?: { error?: string; ok?: string } | null): Raw {
  if (!msg) return raw("");
  if (msg.error) return html`<p class="err" role="alert">${msg.error}</p>`;
  if (msg.ok) return html`<p class="ok" role="status">${msg.ok}</p>`;
  return raw("");
}
