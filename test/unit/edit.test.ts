import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DESCRIPTIONS, GET_INDEX_SCOPE_RULE } from "../../src/mcp/descriptions";
import { GENERAL_PRINCIPLES } from "../../src/mcp/guidance";
import { EDIT_CSP, EXTENSION_PATH, VSCODE_BASE, VSCODE_VERSION, editConfig } from "../../src/web/edit";

describe("online editor config", () => {
  it("pins the same Code-OSS version as package.json", () => {
    const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
    expect(pkg.devDependencies["code-oss"]).toBe(VSCODE_VERSION);
    expect(VSCODE_BASE).toBe(`/edit/static/vscode-${VSCODE_VERSION}`);
  });

  it("CSP is tight: same origin only, no eval, never framed", () => {
    const d = Object.fromEntries(EDIT_CSP.split("; ").map((x) => [x.split(" ")[0], x.split(" ").slice(1).join(" ")]));
    expect(d["default-src"]).toBe("'none'");
    expect(d["script-src"]).toBe("'self' 'wasm-unsafe-eval'");
    expect(d["connect-src"]).toBe("'self'");
    expect(d["frame-ancestors"]).toBe("'none'");
    expect(EDIT_CSP).not.toMatch(/'unsafe-eval'|https?:|\*/);
  });

  it("workbench options mount memory:/ and load our extension from the same origin", () => {
    const cfg = editConfig(new Request("https://memory.example.com/edit"), {
      id: "s",
      method: "password",
      user: { id: "u1", display_name: "Alice", email: null, role: "user", created_at: "" },
    } as never) as { workbench: Record<string, any> };
    expect(cfg.workbench.folderUri).toEqual({ scheme: "memory", authority: "", path: "/" });
    expect(cfg.workbench.additionalBuiltinExtensions).toEqual([{ scheme: "https", authority: "memory.example.com", path: EXTENSION_PATH }]);
    expect(cfg.workbench.productConfiguration.webviewContentExternalBaseUrlTemplate).toMatch(/^https:\/\/memory\.example\.com\//);
    expect(cfg.workbench.configurationDefaults["chat.disableAIFeatures"]).toBe(true);
  });
});

describe("get_index scope guidance", () => {
  it("tells chat Claude to omit scope and never use the user's name", () => {
    expect(DESCRIPTIONS.get_index).toContain(GET_INDEX_SCOPE_RULE);
    expect(GET_INDEX_SCOPE_RULE).toMatch(/WITHOUT scope/);
    expect(GET_INDEX_SCOPE_RULE).toMatch(/never the user's name/);
    expect(GENERAL_PRINCIPLES).toMatch(/claude\.ai chat call it WITHOUT scope/);
  });
});
