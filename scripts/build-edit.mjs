#!/usr/bin/env node
// Builds public/ — the Workers static assets of the online editor (/edit):
//
//   public/_headers                          headers for the static files
//   public/edit/static/vscode-<V>/           Code-OSS web workbench from the npm package
//                                            `code-oss@<V>` (MIT; built from microsoft/vscode by
//                                            GitHub Actions with npm provenance). Subset only;
//                                            the main bundle is minified; files over the Workers
//                                            per-asset limit are split into parts that the
//                                            Worker concatenates (src/web/edit.ts).
//   public/edit/static/ext/                  our built-in web extension (memory:/ file system,
//                                            sidebar views, status bar; media/ = icons)
//   public/edit/static/boot.js               workbench bootstrap
//
// Runs automatically before `wrangler dev` / `wrangler deploy` (wrangler.jsonc "build"),
// and from the test scripts. Skips the work when nothing changed (public/.stamp).
//
//   node scripts/build-edit.mjs [--force]

import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "public");
const STATIC = join(OUT, "edit", "static");
const PKG = join(ROOT, "node_modules", "code-oss");
const EDITOR = join(ROOT, "editor");

/** Must match src/web/edit.ts VSCODE_VERSION and the pinned devDependency. */
const vscodeVersion = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")).version;
const expected = /VSCODE_VERSION = "([^"]+)"/.exec(readFileSync(join(ROOT, "src", "web", "edit.ts"), "utf8"))?.[1];
if (vscodeVersion !== expected) {
  console.error(`build-edit: node_modules/code-oss is ${vscodeVersion}, src/web/edit.ts expects ${expected}. Run npm ci.`);
  process.exit(1);
}

// Workers static assets: 25 MiB per file; 20,000 files per version (Free plan).
const MAX_ASSET = 25 * 1024 * 1024;
const SPLIT_ABOVE = 24 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;
const MAX_FILES = 19_000;

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- stamp

const hash = createHash("sha256");
hash.update(`code-oss@${vscodeVersion}\n`);
hash.update(readFileSync(fileURLToPath(import.meta.url)));
for (const f of walk(EDITOR).sort()) hash.update(relative(ROOT, f)).update(readFileSync(f));
const stamp = hash.digest("hex");
const stampFile = join(OUT, ".stamp");
if (!process.argv.includes("--force") && existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) {
  console.log(`build-edit: public/ is up to date (code-oss ${vscodeVersion})`);
  process.exit(0);
}

const t0 = Date.now();
rmSync(OUT, { recursive: true, force: true });
mkdirSync(STATIC, { recursive: true });

// ---------------------------------------------------------------- Code-OSS web

const vsDir = join(STATIC, `vscode-${vscodeVersion}`);
const SKIP = [
  /^out\/vs\/sessions\//, // Agents window, not used
  /^out\/nls\.(keys|metadata|messages)\.json$/, // build metadata
  /^nls\/(?!zh-tw\/)/, // only the Traditional Chinese language pack
  /^package\.json$/,
  /^README\.md$/,
  /^index\.html$/, // we render our own page (/edit)
  /\.map$/,
];
let copied = 0;
for (const f of walk(PKG)) {
  const rel = relative(PKG, f).split("\\").join("/");
  if (SKIP.some((re) => re.test(rel))) continue;
  const dest = join(vsDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(f, dest);
  copied++;
}
cpSync(join(EDITOR, "licenses", "vscode-LICENSE.txt"), join(vsDir, "LICENSE.txt"));
cpSync(join(EDITOR, "licenses", "vscode-ThirdPartyNotices.txt"), join(vsDir, "ThirdPartyNotices.txt"));

// Minify the workbench bundle (unminified upstream: ~50 MB JS, ~2.6 MB CSS). Whitespace,
// syntax and local identifiers only; no property mangling.
for (const rel of ["out/vs/workbench/workbench.web.main.internal.js", "out/vs/workbench/workbench.web.main.internal.css"]) {
  const p = join(vsDir, rel);
  const src = readFileSync(p, "utf8");
  const r = await esbuild.transform(src, { loader: rel.endsWith(".css") ? "css" : "js", minify: true, legalComments: "none", charset: "utf8" });
  writeFileSync(p, r.code);
  console.log(`build-edit: minified ${rel}: ${(src.length / 1e6).toFixed(1)} MB → ${(r.code.length / 1e6).toFixed(1)} MB`);
}

// Split what is still above the per-asset limit.
const split = [];
for (const f of walk(vsDir)) {
  const size = statSync(f).size;
  if (size <= SPLIT_ABOVE) continue;
  const buf = readFileSync(f);
  const parts = [];
  for (let i = 0, n = 0; i < buf.length; i += PART_SIZE, n++) {
    const name = `${f.slice(f.lastIndexOf("/") + 1)}.part${n}`;
    writeFileSync(join(dirname(f), name), buf.subarray(i, i + PART_SIZE));
    parts.push(name);
  }
  const contentType = f.endsWith(".js") ? "text/javascript; charset=utf-8" : f.endsWith(".css") ? "text/css; charset=utf-8" : "application/octet-stream";
  writeFileSync(`${f}.parts.json`, JSON.stringify({ parts, size: buf.length, contentType }));
  rmSync(f);
  split.push(`${relative(vsDir, f)} (${(size / 1048576).toFixed(1)} MiB → ${parts.length} parts)`);
}

// ---------------------------------------------------------------- our files

const extDir = join(STATIC, "ext");
mkdirSync(join(extDir, "dist"), { recursive: true });
cpSync(join(EDITOR, "extension", "package.json"), join(extDir, "package.json"));
cpSync(join(EDITOR, "extension", "media"), join(extDir, "media"), { recursive: true }); // view container icon
await esbuild.build({
  entryPoints: [join(EDITOR, "extension", "src", "extension.ts")],
  outfile: join(extDir, "dist", "extension.js"),
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["vscode"],
  logLevel: "warning",
});
cpSync(join(EDITOR, "boot.js"), join(STATIC, "boot.js"));

writeFileSync(
  join(OUT, "_headers"),
  `# Generated by scripts/build-edit.mjs
/edit/static/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Cross-Origin-Resource-Policy: same-origin
  X-Frame-Options: SAMEORIGIN
  Content-Security-Policy: frame-ancestors 'self'

/edit/static/vscode-${vscodeVersion}/*
  Cache-Control: public, max-age=31536000, immutable

/edit/static/ext/*
  Cache-Control: no-cache

/edit/static/boot.js
  Cache-Control: no-cache
`,
);

// ---------------------------------------------------------------- checks

const all = walk(OUT);
const biggest = all.reduce((a, f) => Math.max(a, statSync(f).size), 0);
if (biggest > MAX_ASSET) throw new Error(`build-edit: an asset is larger than 25 MiB (${biggest} bytes)`);
if (all.length > MAX_FILES) throw new Error(`build-edit: too many assets (${all.length})`);
const total = all.reduce((a, f) => a + statSync(f).size, 0);
writeFileSync(join(OUT, ".assetsignore"), ".stamp\n.assetsignore\n");
writeFileSync(stampFile, stamp);
console.log(
  `build-edit: code-oss ${vscodeVersion}: ${copied} files copied; ${all.length} assets, ${(total / 1048576).toFixed(0)} MiB, ` +
    `largest ${(biggest / 1048576).toFixed(1)} MiB; split: ${split.join(", ") || "none"} (${((Date.now() - t0) / 1000).toFixed(1)} s)`,
);
