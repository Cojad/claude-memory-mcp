/**
 * /edit — the online editor: Code-OSS web workbench (static assets under /edit/static/,
 * built by scripts/build-edit.mjs) with our built-in extension that mounts memory:/.
 * The page itself is rendered here so that it requires a session and gets its own CSP.
 */
import type { Env } from "../env";
import { esc } from "./html";
import { isHttps, type CurrentSession } from "./http";

/** Pinned Code-OSS web build (npm `code-oss`, devDependency). Checked by scripts/build-edit.mjs. */
export const VSCODE_VERSION = "1.149.0";
export const STATIC_PREFIX = "/edit/static/";
export const VSCODE_BASE = `${STATIC_PREFIX}vscode-${VSCODE_VERSION}`;
export const EXTENSION_PATH = `${STATIC_PREFIX}ext`;

/**
 * As tight as the workbench allows: everything from our own origin; inline styles (the
 * workbench sets style attributes / <style> at runtime); WebAssembly (TextMate grammars,
 * oniguruma); blob: workers; same-origin frames (extension host iframe). Never framed.
 */
export const EDIT_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function editConfig(request: Request, s: CurrentSession): Record<string, unknown> {
  const url = new URL(request.url);
  const who = s.user.display_name ?? s.user.email ?? s.user.id;
  return {
    vscodeBase: VSCODE_BASE,
    language: "zh-tw",
    workbench: {
      productConfiguration: {
        nameShort: "Claude 記憶",
        nameLong: "Claude 記憶 — 線上編輯器",
        applicationName: "claude-memory",
        dataFolderName: ".claude-memory",
        version: VSCODE_VERSION,
        // Webviews (e.g. Markdown preview) need a separate origin per webview; we serve none,
        // and do not load Microsoft's CDN. Points at our own copy, which refuses to run.
        webviewContentExternalBaseUrlTemplate: `${url.origin}${VSCODE_BASE}/out/vs/workbench/contrib/webview/browser/pre/`,
        extensionsGallery: undefined,
        linkProtectionTrustedDomains: [url.origin],
      },
      folderUri: { scheme: "memory", authority: "", path: "/" },
      additionalBuiltinExtensions: [{ scheme: url.protocol.replace(":", ""), authority: url.host, path: EXTENSION_PATH }],
      enableWorkspaceTrust: false,
      configurationDefaults: {
        "workbench.startupEditor": "none",
        "workbench.tips.enabled": false,
        "workbench.enableExperiments": false,
        "workbench.secondarySideBar.defaultVisibility": "hidden",
        "chat.disableAIFeatures": true,
        "telemetry.telemetryLevel": "off",
        "update.mode": "none",
        "extensions.ignoreRecommendations": true,
        "security.workspace.trust.enabled": false,
        "files.autoSave": "off",
        "files.insertFinalNewline": true,
        "[markdown]": { "editor.wordWrap": "on", "editor.quickSuggestions": { comments: "off", strings: "off", other: "off" } },
      },
      // Bottom-left entry: opens our sidebar. The account itself is a status bar item of the
      // extension (right side), so it is not repeated here. (homeIndicator is unused by 1.149.)
      windowIndicator: { label: "$(book) Claude 記憶", tooltip: `Claude 記憶 (${who}): 開啟側邊欄`, command: "workbench.view.extension.claude-memory" },
    },
  };
}

export function editPage(request: Request, s: CurrentSession): Response {
  const cfg = JSON.stringify(editConfig(request, s));
  const body = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, minimum-scale=1.0, user-scalable=no">
<meta name="robots" content="noindex">
<title>記憶編輯器 · Claude 記憶</title>
<link rel="icon" href="${VSCODE_BASE}/favicon.ico" type="image/x-icon">
<link rel="stylesheet" href="${VSCODE_BASE}/out/vs/workbench/workbench.web.main.internal.css">
<meta id="memory-edit-config" data-settings="${esc(cfg)}">
</head>
<body aria-label="">
<noscript>線上編輯器需要 JavaScript。</noscript>
<script type="module" src="${STATIC_PREFIX}boot.js"></script>
</body>
</html>`;
  const h = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": EDIT_CSP,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
  });
  if (isHttps(request)) h.set("Strict-Transport-Security", "max-age=31536000");
  return new Response(body, { headers: h });
}

/**
 * Static files above the Workers per-asset size limit are stored as parts plus a
 * `<file>.parts.json` manifest (scripts/build-edit.mjs); stream them back as one file.
 */
export async function serveSplitAsset(request: Request, env: Env, path: string): Promise<Response | null> {
  if (!env.ASSETS || !path.startsWith(`${VSCODE_BASE}/`) || path.includes("..") || path.endsWith(".parts.json")) return null;
  const manifest = await env.ASSETS.fetch(new URL(`${path}.parts.json`, request.url));
  if (!manifest.ok) return null;
  const { parts, size, contentType } = (await manifest.json()) as { parts: string[]; size: number; contentType: string };
  const headers = {
    "Content-Type": contentType,
    "Content-Length": String(size),
    "Cache-Control": "public, max-age=31536000, immutable",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
  };
  if (request.method === "HEAD") return new Response(null, { headers });
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  const assets = env.ASSETS;
  const { readable, writable } = new FixedLengthStream(size);
  const pump = async () => {
    for (const part of parts) {
      const r = await assets.fetch(new URL(`${dir}${part}`, request.url));
      if (!r.ok || !r.body) throw new Error(`missing asset part ${dir}${part}`);
      await r.body.pipeTo(writable, { preventClose: true });
    }
    await writable.close();
  };
  pump().catch((e) => writable.abort(e).catch(() => undefined));
  return new Response(readable, { headers });
}
