// Boots the Code-OSS web workbench for /edit. The configuration (workbench options) is
// rendered by the Worker into <meta id="memory-edit-config" data-settings="…"> so that the
// page needs no inline script (CSP script-src 'self').
const el = document.getElementById("memory-edit-config");
const cfg = JSON.parse(el.getAttribute("data-settings"));

globalThis._VSCODE_FILE_ROOT = new URL(`${cfg.vscodeBase}/out/`, location.href).href;
// Localized UI strings (falls back to English when the language pack is missing).
try {
  await import(new URL(`${cfg.vscodeBase}/nls/${cfg.language}/nls.messages.js`, location.href).href);
} catch {
  await import(new URL(`${cfg.vscodeBase}/out/nls.messages.js`, location.href).href);
}
const { default: create } = await import(new URL(`${cfg.vscodeBase}/workbench.js`, location.href).href);
create(document.body, cfg.workbench);
