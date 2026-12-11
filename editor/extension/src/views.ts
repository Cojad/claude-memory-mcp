// Sidebar ("Claude 記憶" view container) and status bar of the online editor. Native UI
// only (TreeViews, quick picks, modal messages, status bar items): webviews do not work in
// this deployment (they need a separate origin per webview).
import * as vscode from "vscode";

export const SCHEME = "memory";
export const VERSION_SCHEME = "memory-version";
export const INDEX = "MEMORY.md";

export interface VersionList {
  path: string;
  current: { version: number; updatedAt: string; deleted: boolean } | null;
  versions: { version: number; writtenAt: string; replacedAt: string | null; current: boolean; deleted: boolean }[];
}

export interface MemoryInfo {
  path: string;
  scope: string;
  name: string;
  type: string;
  description: string;
  modified: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  related: { name: string; path: string | null }[];
}

export type Mode = "split" | "mcp_only" | "local_first";

export interface PreferencesView {
  mode: Mode;
  overrides: { scope: string; mode: Mode }[];
  scopes: string[];
  updatedAt: string | null;
}

export interface Me {
  displayName: string;
  email: string | null;
  role: "admin" | "user";
  providers: string[];
  createdAt: string;
  counts: { global: number; projects: Record<string, number>; total: number };
}

export const MODES: Mode[] = ["split", "mcp_only", "local_first"];
export const MODE_LABEL: Record<Mode, string> = { split: "分工 (預設)", mcp_only: "只用雲端記憶", local_first: "本機為主" };
const MODE_HELP: Record<Mode, string> = {
  split: "跨環境有用的 (偏好、工作習慣、專案決定) 存到雲端; 只跟這台電腦有關的 (本機路徑、工具設定) 存在本機自動記憶。",
  mcp_only: "全部存到雲端, 本機 Claude Code 不寫自動記憶 (請自己在本機設定 autoMemoryEnabled: false)。",
  local_first: "照原生方式寫本機自動記憶; 只有明確說「存到雲端」或屬於偏好與工作方式時才存到雲端。",
};
const TYPE_LABEL: Record<string, string> = { user: "使用者", feedback: "回饋 / 偏好", project: "專案", reference: "參考資料" };
const PROVIDER_LABEL: Record<string, string> = { github: "GitHub", google: "Google" };

export const localTime = (iso: string) => new Date(iso).toLocaleString("zh-TW", { hour12: false });
export const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
export const apiPath = (uri: vscode.Uri) => uri.path.replace(/^\/+/, "");
export const memoryUri = (path: string) => vscode.Uri.from({ scheme: SCHEME, path: `/${path}` });

export class ApiCallError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** JSON calls to /api/* (session cookie; X-Requested-With on writes). */
export class Http {
  constructor(
    readonly origin: string,
    private readonly onUnauthorized: () => void,
  ) {}

  async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = method === "GET" ? {} : { "X-Requested-With": "memory-editor" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(new URL(path, this.origin).toString(), {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try {
        message = ((await res.json()) as { message?: string }).message ?? message;
      } catch {
        // not JSON
      }
      if (res.status === 401) this.onUnauthorized();
      throw new ApiCallError(res.status, message);
    }
    return (await res.json()) as T;
  }
}

/** The memory file shown in the active editor tab (diff editors: the right side). */
export function activeMemoryUri(): vscode.Uri | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  let uri: vscode.Uri | undefined;
  if (input instanceof vscode.TabInputText) uri = input.uri;
  else if (input instanceof vscode.TabInputTextDiff) uri = input.modified;
  else uri = vscode.window.activeTextEditor?.document.uri;
  if (!uri) return undefined;
  if (uri.scheme === VERSION_SCHEME) return uri.with({ scheme: SCHEME, query: "" });
  return uri.scheme === SCHEME ? uri : undefined;
}

const isIndex = (uri: vscode.Uri) => basename(uri.path) === INDEX;
const isMemoryFile = (uri: vscode.Uri) => /^\/(global|projects\/[^/]+)\/[^/]+\.md$/.test(uri.path) && !isIndex(uri);

function item(label: string, o: Partial<vscode.TreeItem> & { icon?: string } = {}): vscode.TreeItem {
  const { icon, ...rest } = o;
  const t = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
  Object.assign(t, rest);
  if (icon) t.iconPath = new vscode.ThemeIcon(icon);
  return t;
}

abstract class Provider<T extends vscode.TreeItem> implements vscode.TreeDataProvider<T> {
  protected readonly emitter = new vscode.EventEmitter<T | undefined | void>();
  readonly onDidChangeTreeData = this.emitter.event;
  view?: vscode.TreeView<T>;
  getTreeItem(e: T): vscode.TreeItem {
    return e;
  }
  abstract getChildren(e?: T): vscode.ProviderResult<T[]>;
  fire(): void {
    this.emitter.fire();
  }
  protected setMessage(m: string | undefined): void {
    if (this.view) this.view.message = m;
  }
}

// ------------------------------------------------------------------ 快速操作

class QuickProvider extends Provider<vscode.TreeItem> {
  getChildren(): vscode.TreeItem[] {
    const cmd = (command: string, title: string) => ({ command, title });
    return [
      item("帳號", { icon: "account", description: "/account・新分頁", command: cmd("memory.openAccount", "帳號"), tooltip: "在新分頁開啟帳號頁 (登入方式、用量)" }),
      item("設定", { icon: "settings-gear", description: "/settings・新分頁", command: cmd("memory.openSettings", "設定"), tooltip: "在新分頁開啟設定頁 (分工模式、匯出匯入)" }),
      item("匯出 zip", { icon: "cloud-download", description: "下載整個記憶樹", command: cmd("memory.exportZip", "匯出 zip"), tooltip: "下載 zip (與本機相同的目錄結構)" }),
      item("匯入 zip", { icon: "cloud-upload", description: "設定頁・新分頁", command: cmd("memory.importZip", "匯入 zip"), tooltip: "在新分頁開啟設定頁的匯入區塊" }),
      item("重新整理", { icon: "refresh", description: "重新讀取伺服器", command: cmd("memory.refresh", "重新整理"), tooltip: "重新讀取檔案樹、內容與側邊欄 (在別的環境改過記憶時使用)" }),
      item("登出", { icon: "sign-out", command: cmd("memory.logout", "登出"), tooltip: "登出並回到登入頁" }),
      item("危險操作", { icon: "warning", description: "/account・新分頁", command: cmd("memory.openDanger", "危險操作"), tooltip: "在新分頁開啟帳號頁的危險操作: 清除全部歷史、重置記憶、刪除帳號 (都需要輸入確認文字)" }),
    ];
  }
}

// ------------------------------------------------------------------ 目前檔案

type FileState =
  | { kind: "none" }
  | { kind: "index"; uri: vscode.Uri }
  | { kind: "missing"; uri: vscode.Uri }
  | { kind: "error"; uri: vscode.Uri; message: string }
  | { kind: "info"; uri: vscode.Uri; info: MemoryInfo };

export class RelatedItem extends vscode.TreeItem {
  constructor(
    readonly name: string,
    path: string | null,
  ) {
    super(name, vscode.TreeItemCollapsibleState.None);
    this.contextValue = "related";
    if (path) {
      this.description = path;
      this.iconPath = new vscode.ThemeIcon("link");
      this.command = { command: "vscode.open", title: "開啟", arguments: [memoryUri(path)] };
      this.tooltip = `開啟 ${path}`;
    } else {
      this.description = "找不到這個記憶";
      this.iconPath = new vscode.ThemeIcon("warning");
    }
  }
}

class CurrentFileProvider extends Provider<vscode.TreeItem> {
  state: FileState = { kind: "none" };
  constructor(private readonly http: Http) {
    super();
  }

  async load(uri: vscode.Uri | undefined): Promise<void> {
    if (!uri) this.state = { kind: "none" };
    else if (isIndex(uri)) this.state = { kind: "index", uri };
    else if (!isMemoryFile(uri)) this.state = { kind: "none" };
    else {
      try {
        const info = await this.http.call<MemoryInfo>("GET", `/api/fs/info?path=${encodeURIComponent(apiPath(uri))}`);
        this.state = { kind: "info", uri, info };
      } catch (e) {
        this.state = e instanceof ApiCallError && e.status === 404 ? { kind: "missing", uri } : { kind: "error", uri, message: String((e as Error).message) };
      }
    }
    const s = this.state;
    this.setMessage(
      s.kind === "none"
        ? "沒有開啟記憶檔。在檔案總管點一個記憶檔, 這裡會顯示它的分類、說明與相關記憶。"
        : s.kind === "index"
          ? "MEMORY.md 是伺服器依各記憶檔自動產生的索引 (唯讀), 沒有分類與版本紀錄。"
          : s.kind === "missing"
            ? `${basename(s.uri.path)} 還沒存到伺服器 (新檔案通過驗證存檔後才會出現)。`
            : s.kind === "error"
              ? `讀取失敗: ${s.message}`
              : undefined,
    );
    this.emitter.fire();
  }

  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (this.state.kind !== "info") return [];
    const i = this.state.info;
    if (e) return e.contextValue === "related-root" ? i.related.map((r) => new RelatedItem(r.name, r.path)) : [];
    const scopeLabel = i.scope === "global" ? "global (全域)" : i.scope;
    const out = [
      item("名稱", { icon: "symbol-key", description: i.name, tooltip: i.name }),
      item("分類", { icon: "tag", description: `${i.type}・${TYPE_LABEL[i.type] ?? i.type}` }),
      item("Scope", { icon: i.scope === "global" ? "globe" : "folder", description: scopeLabel }),
      item("說明", { icon: "note", description: i.description, tooltip: i.description }),
      item("最後修改", { icon: "clock", description: localTime(i.updatedAt), tooltip: `建立於 ${localTime(i.createdAt)}` }),
      item("目前版本", { icon: "versions", description: `第 ${i.version} 版`, command: { command: "memory.showSidebarVersions", title: "版本紀錄" } }),
    ];
    if (i.related.length) {
      const root = new vscode.TreeItem(`相關記憶 (${i.related.length})`, vscode.TreeItemCollapsibleState.Expanded);
      root.iconPath = new vscode.ThemeIcon("references");
      root.contextValue = "related-root";
      root.id = `related:${i.path}:${i.related.map((r) => r.name).join(",")}`;
      out.push(root);
    } else {
      out.push(item("相關記憶", { icon: "references", description: "無" }));
    }
    return out;
  }
}

// ------------------------------------------------------------------ 版本紀錄

export class VersionItem extends vscode.TreeItem {
  constructor(
    readonly uri: vscode.Uri,
    readonly version: number,
    current: boolean,
    deleted: boolean,
    writtenAt: string,
    replacedAt: string | null,
  ) {
    super(`第 ${version} 版・${localTime(writtenAt)}`, vscode.TreeItemCollapsibleState.None);
    this.id = `${uri.toString()}#${version}`;
    this.contextValue = current ? "version-current" : "version";
    this.description = current ? "目前" : deleted ? "刪除前的最後版本" : undefined;
    this.iconPath = new vscode.ThemeIcon(current ? "circle-filled" : "git-commit");
    this.tooltip = current
      ? `第 ${version} 版 (目前的內容), 存於 ${localTime(writtenAt)}`
      : `第 ${version} 版, 存於 ${localTime(writtenAt)}${replacedAt ? `, 被取代於 ${localTime(replacedAt)}` : ""}\n點一下與目前內容比較; 右邊的按鈕可以還原。`;
    this.command = current
      ? { command: "vscode.open", title: "開啟", arguments: [uri] }
      : { command: "memory.compareVersion", title: "與目前內容比較", arguments: [this] };
  }
}

class VersionsProvider extends Provider<VersionItem> {
  private items: VersionItem[] = [];
  constructor(private readonly http: Http) {
    super();
  }

  async load(uri: vscode.Uri | undefined): Promise<void> {
    this.items = [];
    let message: string | undefined;
    if (!uri || (!isMemoryFile(uri) && !isIndex(uri))) message = "沒有開啟記憶檔。開啟一個記憶檔後, 這裡會列出它的版本。";
    else if (isIndex(uri)) message = "MEMORY.md 由伺服器自動產生, 沒有版本紀錄。";
    else {
      try {
        const list = await this.http.call<VersionList>("GET", `/api/fs/versions?path=${encodeURIComponent(apiPath(uri))}`);
        this.items = list.versions.map((v) => new VersionItem(uri, v.version, v.current, v.deleted, v.writtenAt, v.replacedAt));
        if (!this.items.length) message = `${basename(uri.path)} 還沒有版本紀錄 (新檔案存檔後才會出現)。`;
      } catch (e) {
        message = e instanceof ApiCallError && e.status === 404 ? `${basename(uri.path)} 還沒存到伺服器。` : `讀取失敗: ${(e as Error).message}`;
      }
    }
    this.setMessage(message);
    if (this.view) this.view.description = uri && isMemoryFile(uri) ? basename(uri.path) : undefined;
    this.emitter.fire();
  }

  getChildren(e?: VersionItem): VersionItem[] {
    return e ? [] : this.items;
  }
}

// ------------------------------------------------------------------ 分工模式

class ModeProvider extends Provider<vscode.TreeItem> {
  prefs?: PreferencesView;
  constructor(private readonly http: Http) {
    super();
  }

  async load(): Promise<PreferencesView | undefined> {
    try {
      this.prefs = await this.http.call<PreferencesView>("GET", "/api/preferences");
      this.setMessage(undefined);
    } catch (e) {
      this.setMessage(`讀取失敗: ${(e as Error).message}`);
    }
    this.emitter.fire();
    return this.prefs;
  }

  getChildren(e?: vscode.TreeItem): vscode.TreeItem[] {
    if (e || !this.prefs) return [];
    const p = this.prefs;
    const help = (m: Mode) => new vscode.MarkdownString(`**${m}** — ${MODE_LABEL[m]}\n\n${MODE_HELP[m]}\n\n只影響本機的 Claude Code CLI; claude.ai 與雲端 session 一律存到雲端。`);
    const out = [
      item("預設模式", {
        icon: "globe",
        description: `${p.mode}・${MODE_LABEL[p.mode]}`,
        tooltip: help(p.mode),
        contextValue: "global-mode",
        command: { command: "memory.setMode", title: "變更分工模式" },
      }),
    ];
    for (const o of p.overrides) {
      const t = item(o.scope, {
        icon: "folder",
        description: `${o.mode}・${MODE_LABEL[o.mode]}`,
        tooltip: help(o.mode),
        contextValue: "override",
      });
      t.command = { command: "memory.editOverride", title: "變更專案覆寫", arguments: [t] };
      (t as vscode.TreeItem & { scope?: string }).scope = o.scope;
      out.push(t);
    }
    out.push(item("新增專案覆寫…", { icon: "add", command: { command: "memory.addOverride", title: "新增專案覆寫" }, tooltip: "讓某個專案 (scope) 用不同的模式" }));
    return out;
  }
}

// ------------------------------------------------------------------ wiring

export interface Ui {
  refreshAll(): Promise<void>;
  refreshFile(): void;
}

export function registerUi(context: vscode.ExtensionContext, http: Http, onFileChange: vscode.Event<vscode.FileChangeEvent[]>): Ui {
  const quick = new QuickProvider();
  const current = new CurrentFileProvider(http);
  const versions = new VersionsProvider(http);
  const modes = new ModeProvider(http);
  quick.view = vscode.window.createTreeView("memory.quick", { treeDataProvider: quick });
  current.view = vscode.window.createTreeView("memory.currentFile", { treeDataProvider: current });
  versions.view = vscode.window.createTreeView("memory.versions", { treeDataProvider: versions });
  modes.view = vscode.window.createTreeView("memory.mode", { treeDataProvider: modes });
  modes.view.description = "本機 CLI";

  const account = vscode.window.createStatusBarItem("memory.account", vscode.StatusBarAlignment.Right, 100);
  account.name = "Claude 記憶: 帳號";
  account.text = "$(account) …";
  account.command = "memory.showAccount";
  const mode = vscode.window.createStatusBarItem("memory.mode", vscode.StatusBarAlignment.Right, 99);
  mode.name = "Claude 記憶: 分工模式";
  mode.text = "$(cloud) 模式: …";
  mode.command = "memory.setMode";
  account.show();
  mode.show();
  context.subscriptions.push(quick.view, current.view, versions.view, modes.view, account, mode);

  let me: Me | undefined;
  const loadMe = async () => {
    try {
      me = await http.call<Me>("GET", "/api/me");
    } catch {
      return;
    }
    account.text = `$(account) ${me.displayName}`;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${escapeMd(me.displayName)}**${me.role === "admin" ? " (管理員)" : ""}\n\n`);
    if (me.email) md.appendMarkdown(`${escapeMd(me.email)}\n\n`);
    md.appendMarkdown(`登入方式: ${providers(me)}\n\n記憶: ${countsLine(me)}\n\n點一下顯示帳號資訊`);
    account.tooltip = md;
  };
  const renderMode = (p?: PreferencesView) => {
    if (!p) return;
    mode.text = `$(cloud) 模式: ${p.mode}`;
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**本機記憶分工: ${p.mode}** — ${MODE_LABEL[p.mode]}\n\n${MODE_HELP[p.mode]}\n\n`);
    if (p.overrides.length) md.appendMarkdown(`專案覆寫: ${p.overrides.map((o) => `\`${o.scope}\` → ${o.mode}`).join("、")}\n\n`);
    md.appendMarkdown("點一下變更");
    mode.tooltip = md;
  };

  let lastUri: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refreshFile = (force = true) => {
    const uri = activeMemoryUri();
    if (!force && uri?.toString() === lastUri) return;
    lastUri = uri?.toString();
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      void current.load(uri);
      void versions.load(uri);
    }, 150);
  };
  const refreshAll = async () => {
    refreshFile();
    renderMode(await modes.load());
    await loadMe();
  };

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => refreshFile(false)),
    vscode.window.tabGroups.onDidChangeTabs(() => refreshFile(false)),
    vscode.window.tabGroups.onDidChangeTabGroups(() => refreshFile(false)),
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (d.uri.scheme === SCHEME) setTimeout(() => refreshFile(), 300);
    }),
    onFileChange((events) => {
      if (lastUri && events.some((e) => e.uri.toString() === lastUri || e.uri.path === "/")) refreshFile();
      if (events.some((e) => e.type !== vscode.FileChangeType.Changed)) void loadMe();
    }),
  );

  // ---------------------------------------------------------------- mode commands

  async function pickMode(title: string, currentMode: Mode | undefined, extra: (vscode.QuickPickItem & { value: string })[] = []): Promise<string | undefined> {
    const items: (vscode.QuickPickItem & { value: string })[] = [
      ...MODES.map((m) => ({ label: m, description: `${MODE_LABEL[m]}${m === currentMode ? "・目前" : ""}`, detail: MODE_HELP[m], value: m })),
      ...extra,
    ];
    const pick = await vscode.window.showQuickPick(items, { title, placeHolder: "只影響本機的 Claude Code CLI (claude.ai 與雲端 session 一律存到雲端)" });
    return pick?.value;
  }
  async function save(body: Record<string, unknown>, ok: string): Promise<void> {
    try {
      const p = await http.call<PreferencesView>("PUT", "/api/preferences", body);
      modes.prefs = p;
      renderMode(p);
      modes.fire();
      void vscode.window.setStatusBarMessage(`$(check) ${ok}`, 4000);
    } catch (e) {
      void vscode.window.showErrorMessage(`儲存失敗: ${(e as Error).message}`);
    }
  }
  const prefsNow = async () => modes.prefs ?? (await modes.load());
  async function setOverride(scope: string): Promise<void> {
    const p = await prefsNow();
    const cur = p?.overrides.find((o) => o.scope === scope)?.mode;
    const extra = cur ? [{ label: "$(trash) 移除覆寫", description: `改用預設模式 (${p?.mode})`, value: "inherit" }] : [];
    const m = await pickMode(`專案 ${scope} 的分工模式`, cur, extra);
    if (!m) return;
    await save(m === "inherit" ? { scope, remove: true } : { scope, scopeMode: m }, m === "inherit" ? `已移除 ${scope} 的覆寫` : `${scope} 改用 ${m}`);
  }
  const scopeOf = (arg: unknown) => (arg && typeof arg === "object" && "scope" in arg ? String((arg as { scope: unknown }).scope) : undefined);

  context.subscriptions.push(
    vscode.commands.registerCommand("memory.setMode", async () => {
      const p = await prefsNow();
      const m = await pickMode("預設分工模式", p?.mode);
      if (m) await save({ mode: m }, `分工模式改為 ${m}`);
    }),
    vscode.commands.registerCommand("memory.addOverride", async () => {
      const p = await prefsNow();
      const taken = new Set(p?.overrides.map((o) => o.scope));
      const other = { label: "$(edit) 輸入其他專案名稱…", description: "git remote 的 repo 名稱", value: "" };
      const pick = await vscode.window.showQuickPick(
        [...(p?.scopes ?? []).filter((s) => !taken.has(s)).map((s) => ({ label: s, description: "已有記憶的專案", value: s })), other],
        { title: "新增專案覆寫: 選擇專案 (scope)", placeHolder: "選擇專案" },
      );
      if (!pick) return;
      let scope = pick.value;
      if (!scope) {
        scope =
          (await vscode.window.showInputBox({
            title: "新增專案覆寫",
            prompt: "專案名稱 (scope) = git remote 的 repo 名稱",
            placeHolder: "例如 claude-memory-mcp",
            validateInput: (v) => (/^[A-Za-z0-9._-]{1,100}$/.test(v.trim()) ? undefined : "只能用英數字、. _ -"),
          })) ?? "";
        scope = scope.trim();
        if (!scope) return;
      }
      await setOverride(scope);
    }),
    vscode.commands.registerCommand("memory.editOverride", async (arg?: unknown) => {
      const scope = scopeOf(arg);
      if (scope) await setOverride(scope);
    }),
    vscode.commands.registerCommand("memory.removeOverride", async (arg?: unknown) => {
      const scope = scopeOf(arg);
      if (scope) await save({ scope, remove: true }, `已移除 ${scope} 的覆寫`);
    }),

    // ---------------------------------------------------------------- account
    vscode.commands.registerCommand("memory.showAccount", async () => {
      await loadMe();
      if (!me) return void vscode.window.showErrorMessage("讀取帳號資訊失敗。");
      const detail = [
        `顯示名稱: ${me.displayName}`,
        ...(me.email ? [`Email: ${me.email}`] : []),
        `角色: ${me.role === "admin" ? "管理員" : "使用者"}`,
        `登入方式: ${providers(me)}`,
        `建立日期: ${new Date(me.createdAt).toLocaleDateString("zh-TW")}`,
        `記憶數量: ${countsLine(me)}`,
      ].join("\n");
      const pick = await vscode.window.showInformationMessage("帳號資訊", { modal: true, detail }, "開啟帳號頁");
      if (pick === "開啟帳號頁") await vscode.commands.executeCommand("memory.openAccount");
    }),
    vscode.commands.registerCommand("memory.logout", async () => {
      const ok = await vscode.window.showWarningMessage("要登出嗎?", { modal: true, detail: "登出後會回到登入頁。未存檔的變更會遺失。" }, "登出");
      if (ok !== "登出") return;
      try {
        await http.call("POST", "/api/logout");
      } catch (e) {
        if (!(e instanceof ApiCallError && e.status === 401)) return void vscode.window.showErrorMessage(`登出失敗: ${(e as Error).message}`);
      }
      // The session cookie is gone: reloading /edit lands on /login?next=/edit (same tab).
      await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }),
    vscode.commands.registerCommand("memory.showSidebar", () => vscode.commands.executeCommand("workbench.view.extension.claude-memory")),
    vscode.commands.registerCommand("memory.showSidebarVersions", () => vscode.commands.executeCommand("memory.versions.focus")),
  );

  void refreshAll();
  return {
    refreshAll,
    refreshFile: () => refreshFile(),
  };
}

function escapeMd(s: string): string {
  return s.replace(/[\\`*_{}[\]()#+\-.!<>|]/g, "\\$&");
}
function providers(me: Me): string {
  return me.providers.map((p) => PROVIDER_LABEL[p] ?? p).join("、") || "無";
}
function countsLine(me: Me): string {
  const parts = [`global ${me.counts.global}`, ...Object.entries(me.counts.projects).map(([s, n]) => `${s} ${n}`)];
  return `共 ${me.counts.total} 個 (${parts.join("、")})`;
}
