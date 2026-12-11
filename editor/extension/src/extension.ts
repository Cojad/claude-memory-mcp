// Built-in web extension of the online editor (/edit): exposes the signed-in user's memory
// files as the workspace folder memory:/ through the file API (/api/fs/*, session cookie),
// plus version history (diff / restore) and validation errors from the server. The sidebar
// and status bar live in views.ts.
import * as vscode from "vscode";
import { Http, INDEX, SCHEME, VERSION_SCHEME, VersionItem, activeMemoryUri, localTime, registerUi, type VersionList } from "./views";

const CSRF = { "X-Requested-With": "memory-editor" };

interface ApiError {
  error: string;
  message: string;
  errors?: { field: string; message: string }[];
}

interface Stat {
  type: "file" | "directory";
  ctime: number;
  mtime: number;
  size: number;
  readonly: boolean;
  version?: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

/** memory:/global/x.md → "global/x.md" */
const apiPath = (uri: vscode.Uri) => uri.path.replace(/^\/+/, "");
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirname = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

function formatErrors(e: ApiError): string {
  const list = (e.errors ?? []).map((x) => x.message);
  return list.length ? `${e.message}: ${list.join("; ")}` : e.message;
}

export class MemoryApi {
  constructor(readonly origin: string) {}

  async call(method: string, op: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
    const url = new URL(`/api/fs/${op}`, this.origin);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = method === "GET" ? {} : { ...CSRF };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    return fetch(url.toString(), {
      method,
      headers,
      credentials: "same-origin",
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
  }

  async json<T>(method: string, op: string, uri: vscode.Uri, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
    const res = await this.call(method, op, opts);
    if (!res.ok) throw await toFsError(res, uri);
    return (await res.json()) as T;
  }

  async text(op: string, uri: vscode.Uri, query: Record<string, string>): Promise<string> {
    const res = await this.call("GET", op, { query });
    if (!res.ok) throw await toFsError(res, uri);
    return res.text();
  }
}

let onSessionExpired: (() => void) | undefined;

async function toFsError(res: Response, uri: vscode.Uri): Promise<Error> {
  let body: ApiError = { error: "unknown", message: `HTTP ${res.status}` };
  try {
    body = (await res.json()) as ApiError;
  } catch {
    // not JSON
  }
  const msg = formatErrors(body);
  switch (res.status) {
    case 401:
      onSessionExpired?.();
      return vscode.FileSystemError.Unavailable(msg);
    case 404:
      return vscode.FileSystemError.FileNotFound(uri);
    case 409:
      return body.error === "exists" ? vscode.FileSystemError.FileExists(uri) : vscode.FileSystemError.NoPermissions(msg);
    case 403:
      return vscode.FileSystemError.NoPermissions(msg);
    default: {
      const err = new vscode.FileSystemError(msg);
      (err as Error & { apiError?: ApiError }).apiError = body;
      return err;
    }
  }
}

function template(name: string, scope: string): string {
  return [
    "---",
    `name: ${name}`,
    "description: 一行描述 (會顯示在 MEMORY.md)",
    "metadata:",
    `  type: ${scope === "global" ? "feedback" : "project"}`,
    "---",
    "",
    "記憶內容。",
    "",
    "**Why:** 原因",
    "**How to apply:** 什麼時候、怎麼套用",
    "",
  ].join("\n");
}

export class MemoryFileSystem implements vscode.FileSystemProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.emitter.event;
  /** New empty files live only here until their first valid save. */
  private readonly drafts = new Map<string, { content: Uint8Array; ctime: number; mtime: number }>();

  constructor(
    private readonly api: MemoryApi,
    private readonly diagnostics: vscode.DiagnosticCollection,
  ) {}

  fire(...events: vscode.FileChangeEvent[]): void {
    if (events.length) this.emitter.fire(events);
  }

  private indexOf(path: string): vscode.Uri {
    return vscode.Uri.from({ scheme: SCHEME, path: `/${dirname(path)}/${INDEX}` });
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const p = apiPath(uri);
    const d = this.drafts.get(p);
    if (d) return { type: vscode.FileType.File, ctime: d.ctime, mtime: d.mtime, size: d.content.byteLength };
    const s = await this.api.json<Stat>("GET", "stat", uri, { query: { path: p } });
    return {
      type: s.type === "directory" ? vscode.FileType.Directory : vscode.FileType.File,
      ctime: s.ctime,
      mtime: s.mtime,
      size: s.size,
      ...(s.readonly ? { permissions: vscode.FilePermission.Readonly } : {}),
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const p = apiPath(uri);
    const { entries } = await this.api.json<{ entries: [string, "file" | "directory"][] }>("GET", "list", uri, { query: { path: p } });
    const out: [string, vscode.FileType][] = entries.map(([n, t]) => [n, t === "directory" ? vscode.FileType.Directory : vscode.FileType.File]);
    for (const draft of this.drafts.keys()) {
      if (dirname(draft) === p && !out.some(([n]) => n === basename(draft))) out.push([basename(draft), vscode.FileType.File]);
    }
    return out;
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.api.json("POST", "mkdir", uri, { body: { path: apiPath(uri) } });
    this.fire({ type: vscode.FileChangeType.Created, uri });
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const p = apiPath(uri);
    const d = this.drafts.get(p);
    if (d) return d.content;
    return enc.encode(await this.api.text("read", uri, { path: p }));
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    const p = apiPath(uri);
    const text = dec.decode(content);
    const isDraft = this.drafts.has(p);
    if (text.trim() === "" && options.create && (isDraft || !(await this.exists(uri)))) {
      // "New File" in the explorer: keep a pre-filled draft locally until it is valid.
      const name = basename(p).replace(/\.md$/, "");
      const now = Date.now();
      this.drafts.set(p, { content: enc.encode(template(name, p.startsWith("projects/") ? "project" : "global")), ctime: now, mtime: now });
      this.fire({ type: isDraft ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri });
      return;
    }
    const res = await this.api.call("PUT", "write", {
      query: { path: p, create: options.create || isDraft ? "1" : "0", overwrite: options.overwrite || isDraft ? "1" : "0" },
      body: { content: text },
    });
    if (!res.ok) {
      const err = await toFsError(res, uri);
      const apiError = (err as Error & { apiError?: ApiError }).apiError;
      if (apiError?.errors?.length) this.showDiagnostics(uri, text, apiError);
      throw err;
    }
    const out = (await res.json()) as { status: string; content: string; possibleDuplicates: { scope: string; name: string; similarity: number }[] };
    this.diagnostics.delete(uri);
    this.drafts.delete(p);
    this.fire(
      { type: out.status === "created" && !isDraft ? vscode.FileChangeType.Created : vscode.FileChangeType.Changed, uri },
      { type: vscode.FileChangeType.Changed, uri: this.indexOf(p) },
    );
    // Show what the server stored (canonical form, new `modified`). Not for "unchanged",
    // whose stored content may legitimately differ (e.g. after save participants): no loops.
    if (out.status !== "unchanged" && typeof out.content === "string" && out.content !== text) {
      this.pendingSync.set(uri.toString(), { sent: text, stored: out.content });
      setTimeout(() => this.pendingSync.delete(uri.toString()), 10_000);
    }
    if (out.possibleDuplicates?.length) {
      void vscode.window.showInformationMessage(
        `已存檔。可能與這些記憶重複: ${out.possibleDuplicates.map((d) => `${d.scope}/${d.name} (${d.similarity})`).join(", ")}`,
      );
    }
  }

  private readonly pendingSync = new Map<string, { sent: string; stored: string }>();

  /**
   * After a save completed (onDidSaveTextDocument): replace the document's text with the
   * stored content and save again, which the server answers with "unchanged".
   */
  async syncAfterSave(doc: vscode.TextDocument): Promise<void> {
    const p = this.pendingSync.get(doc.uri.toString());
    if (!p) return;
    this.pendingSync.delete(doc.uri.toString());
    if (doc.isDirty || doc.getText() !== p.sent) return;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(0, 0, doc.lineCount, 0), p.stored);
    if (await vscode.workspace.applyEdit(edit)) await doc.save();
  }

  private showDiagnostics(uri: vscode.Uri, text: string, e: ApiError): void {
    const lines = text.split("\n");
    const lineOf = (field: string) => {
      const key = field === "how_to_apply" ? "**How to apply:**" : field === "why" ? "**Why:**" : field === "type" ? "type:" : `${field}:`;
      const i = lines.findIndex((l) => l.includes(key));
      return i >= 0 ? i : 0;
    };
    this.diagnostics.set(
      uri,
      (e.errors ?? []).map((x) => {
        const line = lineOf(x.field);
        const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, (lines[line] ?? "").length), x.message, vscode.DiagnosticSeverity.Error);
        d.source = "Claude 記憶";
        return d;
      }),
    );
  }

  private async exists(uri: vscode.Uri): Promise<boolean> {
    const res = await this.api.call("GET", "stat", { query: { path: apiPath(uri) } });
    return res.ok;
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    const p = apiPath(uri);
    if (this.drafts.delete(p)) {
      this.fire({ type: vscode.FileChangeType.Deleted, uri });
      return;
    }
    await this.api.json("POST", "delete", uri, { body: { path: p, recursive: options.recursive } });
    this.diagnostics.delete(uri);
    this.fire({ type: vscode.FileChangeType.Deleted, uri }, { type: vscode.FileChangeType.Changed, uri: this.indexOf(p) });
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    const from = apiPath(oldUri);
    const to = apiPath(newUri);
    const draft = this.drafts.get(from);
    if (draft) {
      this.drafts.delete(from);
      this.drafts.set(to, draft);
      this.fire({ type: vscode.FileChangeType.Deleted, uri: oldUri }, { type: vscode.FileChangeType.Created, uri: newUri });
      return;
    }
    const out = await this.api.json<{ moved: string[]; relinked: string[] }>("POST", "rename", oldUri, {
      body: { from, to, overwrite: options.overwrite },
    });
    const changed = [...new Set([...out.relinked, `${dirname(from)}/${INDEX}`, `${dirname(to)}/${INDEX}`])];
    this.fire(
      { type: vscode.FileChangeType.Deleted, uri: oldUri },
      { type: vscode.FileChangeType.Created, uri: newUri },
      ...changed.map((c) => ({ type: vscode.FileChangeType.Changed, uri: vscode.Uri.from({ scheme: SCHEME, path: `/${c}` }) })),
    );
    if (out.relinked.length) void vscode.window.showInformationMessage(`已改名, 並更新了 ${out.relinked.length} 個記憶裡的連結。`);
  }
}

/** memory-version:/global/x.md?v=3 → old content (read-only). */
class VersionContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly api: MemoryApi) {}
  provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const v = new URLSearchParams(uri.query).get("v") ?? "";
    return this.api.text("version", uri, { path: apiPath(uri), v });
  }
}

function targetUri(arg: unknown): vscode.Uri | undefined {
  if (arg instanceof VersionItem) return arg.uri.with({ scheme: VERSION_SCHEME, query: `v=${arg.version}` });
  if (arg instanceof vscode.Uri) return arg.scheme === VERSION_SCHEME || arg.scheme === SCHEME ? arg : undefined;
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === VERSION_SCHEME) return active;
  return activeMemoryUri();
}

const diffTitle = (uri: vscode.Uri, v: number) => `${basename(uri.path)} (第 ${v} 版) ↔ 目前`;

export function activate(context: vscode.ExtensionContext): void {
  const origin = new URL(context.extensionUri.toString(true)).origin;
  const api = new MemoryApi(origin);
  const diagnostics = vscode.languages.createDiagnosticCollection("claude-memory");
  const fs = new MemoryFileSystem(api, diagnostics);
  let warned = false;
  onSessionExpired = () => {
    if (warned) return;
    warned = true;
    void vscode.window.showErrorMessage("登入已過期, 請重新載入頁面後登入。", "重新載入").then((pick) => {
      warned = false;
      if (pick) void vscode.commands.executeCommand("workbench.action.reloadWindow");
    });
  };

  const http = new Http(origin, () => onSessionExpired?.());
  const ui = registerUi(context, http, fs.onDidChangeFile);

  context.subscriptions.push(
    diagnostics,
    vscode.workspace.registerFileSystemProvider(SCHEME, fs, { isCaseSensitive: true }),
    vscode.workspace.registerTextDocumentContentProvider(VERSION_SCHEME, new VersionContentProvider(api)),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === SCHEME) void fs.syncAfterSave(doc);
    }),
  );

  async function pickVersion(uri: vscode.Uri, placeHolder: string): Promise<number | undefined> {
    const list = await api.json<VersionList>("GET", "versions", uri, { query: { path: apiPath(uri) } });
    if (!list.versions.length) {
      void vscode.window.showInformationMessage(`${basename(list.path)} 沒有版本紀錄。`);
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      list.versions.map((v) => ({
        label: `第 ${v.version} 版`,
        description: localTime(v.writtenAt),
        detail: v.current ? "目前的版本" : v.deleted ? "已刪除前的最後版本" : `被取代於 ${v.replacedAt ? localTime(v.replacedAt) : ""}`,
        version: v.version,
      })),
      { placeHolder },
    );
    return pick?.version;
  }

  context.subscriptions.push(
    vscode.commands.registerCommand("memory.showHistory", async (arg?: unknown) => {
      const t = targetUri(arg);
      if (!t) return void vscode.window.showWarningMessage("請先開啟一個記憶檔。");
      const uri = t.scheme === VERSION_SCHEME ? t.with({ scheme: SCHEME, query: "" }) : t;
      const v = await pickVersion(uri, "選擇要和目前內容比較的版本");
      if (v === undefined) return;
      const left = uri.with({ scheme: VERSION_SCHEME, query: `v=${v}` });
      await vscode.commands.executeCommand("vscode.diff", left, uri, diffTitle(uri, v));
    }),

    vscode.commands.registerCommand("memory.compareVersion", async (arg?: unknown) => {
      if (!(arg instanceof VersionItem)) return vscode.commands.executeCommand("memory.showHistory", arg);
      const left = arg.uri.with({ scheme: VERSION_SCHEME, query: `v=${arg.version}` });
      await vscode.commands.executeCommand("vscode.diff", left, arg.uri, diffTitle(arg.uri, arg.version));
    }),

    vscode.commands.registerCommand("memory.restoreVersion", async (arg?: unknown) => {
      const t = targetUri(arg);
      if (!t) return void vscode.window.showWarningMessage("請先開啟一個記憶檔。");
      const uri = t.with({ scheme: SCHEME, query: "" });
      let v: number | undefined = t.scheme === VERSION_SCHEME ? Number(new URLSearchParams(t.query).get("v")) : undefined;
      if (v === undefined || !Number.isInteger(v)) v = await pickVersion(uri, "選擇要還原的版本");
      if (v === undefined) return;
      const ok = await vscode.window.showWarningMessage(
        `把 ${basename(uri.path)} 還原成第 ${v} 版? (目前的內容會保留在版本紀錄裡)`,
        { modal: true },
        "還原",
      );
      if (ok !== "還原") return;
      try {
        await api.json("POST", "restore", uri, { body: { path: apiPath(uri), version: v } });
      } catch (e) {
        return void vscode.window.showErrorMessage(`還原失敗: ${e instanceof Error ? e.message : String(e)}`);
      }
      fs.fire(
        { type: vscode.FileChangeType.Changed, uri },
        { type: vscode.FileChangeType.Changed, uri: vscode.Uri.from({ scheme: SCHEME, path: `/${dirname(apiPath(uri))}/${INDEX}` }) },
      );
      await vscode.window.showTextDocument(uri);
      ui.refreshFile();
      void vscode.window.showInformationMessage(`已還原成第 ${v} 版。`);
    }),

    vscode.commands.registerCommand("memory.refresh", async () => {
      fs.fire({ type: vscode.FileChangeType.Changed, uri: vscode.Uri.from({ scheme: SCHEME, path: "/" }) });
      await vscode.commands.executeCommand("workbench.files.action.refreshFilesExplorer");
      await ui.refreshAll();
    }),
    vscode.commands.registerCommand("memory.copyName", async (arg?: unknown) => {
      let name: string | undefined;
      if (arg && typeof arg === "object" && "name" in arg && typeof (arg as { name: unknown }).name === "string" && !(arg instanceof vscode.Uri)) {
        name = (arg as { name: string }).name;
      } else {
        const t = targetUri(arg);
        if (t && basename(t.path) !== INDEX) name = basename(t.path).replace(/\.md$/, "");
      }
      if (!name) return void vscode.window.showWarningMessage("請先選一個記憶檔。");
      await vscode.env.clipboard.writeText(name);
      void vscode.window.setStatusBarMessage(`$(check) 已複製記憶名稱: ${name}`, 4000);
    }),
    // Web pages open in a new browser tab (openExternal → window.open(_blank) in Code-OSS web).
    vscode.commands.registerCommand("memory.exportZip", () => vscode.env.openExternal(vscode.Uri.parse(`${origin}/api/export.zip`))),
    vscode.commands.registerCommand("memory.importZip", () => vscode.env.openExternal(vscode.Uri.parse(`${origin}/settings#import`))),
    vscode.commands.registerCommand("memory.openSettings", () => vscode.env.openExternal(vscode.Uri.parse(`${origin}/settings`))),
    vscode.commands.registerCommand("memory.openAccount", () => vscode.env.openExternal(vscode.Uri.parse(`${origin}/account`))),
    // Destructive actions are only on the account page (typed confirmation); never done from here.
    vscode.commands.registerCommand("memory.openDanger", () => vscode.env.openExternal(vscode.Uri.parse(`${origin}/account#danger`))),
  );
}

export function deactivate(): void {
  onSessionExpired = undefined;
}
