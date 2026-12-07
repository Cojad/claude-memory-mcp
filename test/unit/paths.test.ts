import { describe, expect, it } from "vitest";
import {
  indexPath,
  isValidName,
  isValidScope,
  memoryPath,
  normalizeScope,
  parsePath,
  scopeDir,
} from "../../src/memory/paths";

describe("scopeDir / memoryPath / indexPath", () => {
  it("maps global and project scopes", () => {
    expect(scopeDir("global")).toBe("global");
    expect(scopeDir("claude-memory-mcp")).toBe("projects/claude-memory-mcp");
    expect(memoryPath("global", "ship-flow")).toBe("global/ship-flow.md");
    expect(memoryPath("my.repo_x", "deploy-via-actions")).toBe("projects/my.repo_x/deploy-via-actions.md");
    expect(indexPath("global")).toBe("global/MEMORY.md");
    expect(indexPath("claude-memory-mcp")).toBe("projects/claude-memory-mcp/MEMORY.md");
  });
  it("throws on invalid scope or name (path injection guard)", () => {
    expect(() => scopeDir("../etc")).toThrow();
    expect(() => scopeDir("Foo")).toThrow();
    expect(() => indexPath("")).toThrow();
    expect(() => memoryPath("global", "../x")).toThrow();
    expect(() => memoryPath("global", "Ship-Flow")).toThrow();
    expect(() => memoryPath("global", "memory")).toThrow();
  });
});

describe("isValidScope", () => {
  it.each(["global", "claude-memory-mcp", "a", "my.repo", "repo_name", "0day", "a".repeat(64)])("accepts %s", (s) =>
    expect(isValidScope(s)).toBe(true),
  );
  it.each(["", "..", "a..b", ".hidden", "-x", "_x", "Upper", "has space", "a/b", "a".repeat(65), "projects/x", "中文"])(
    "rejects %s",
    (s) => expect(isValidScope(s)).toBe(false),
  );
});

describe("isValidName", () => {
  it("accepts kebab-case and rejects others", () => {
    expect(isValidName("ship-flow")).toBe(true);
    expect(isValidName("a1-b2")).toBe(true);
    expect(isValidName("a".repeat(64))).toBe(true);
    expect(isValidName("a".repeat(65))).toBe(false);
    expect(isValidName("-a")).toBe(false);
    expect(isValidName("a--b")).toBe(false);
    expect(isValidName("a_b")).toBe(false);
    expect(isValidName("memory")).toBe(false);
  });
});

describe("normalizeScope", () => {
  it.each([
    ["claude-memory-mcp", "claude-memory-mcp"],
    ["  Claude-Memory-MCP  ", "claude-memory-mcp"],
    ["claude-memory-mcp.git", "claude-memory-mcp"],
    ["My Repo (copy)", "my-repo-copy"],
    ["foo..bar", "foo.bar"],
    [".dotfiles", "dotfiles"],
    ["__init__", "init"],
    ["中文repo", "repo"],
    ["a".repeat(80), "a".repeat(64)],
    ["Global", "global"],
    ["!!!", ""],
  ])("%s → %s", (raw, expected) => {
    const s = normalizeScope(raw);
    expect(s).toBe(expected);
    if (s) expect(isValidScope(s)).toBe(true);
  });
});

describe("parsePath", () => {
  it("parses index and memory paths, with or without leading slash", () => {
    expect(parsePath("global/MEMORY.md")).toEqual({ scope: "global", name: null, isIndex: true });
    expect(parsePath("/global/ship-flow.md")).toEqual({ scope: "global", name: "ship-flow", isIndex: false });
    expect(parsePath("projects/claude-memory-mcp/MEMORY.md")).toEqual({
      scope: "claude-memory-mcp",
      name: null,
      isIndex: true,
    });
    expect(parsePath("/projects/my.repo/deploy-via-actions.md")).toEqual({
      scope: "my.repo",
      name: "deploy-via-actions",
      isIndex: false,
    });
  });
  it.each([
    "",
    "/",
    "global",
    "global/",
    "global/ship-flow",
    "global/ship-flow.txt",
    "global/Ship-Flow.md",
    "global/memory.md",
    "global/sub/ship-flow.md",
    "projects/global/ship-flow.md",
    "projects/../ship-flow.md",
    "projects/a..b/x.md",
    "projects/Upper/x.md",
    "projects/x",
    "projects/x/",
    "other/x.md",
    "//global/x.md",
    "global/x.md/",
  ])("rejects %j", (p) => expect(parsePath(p)).toBeNull());
  it("round-trips with memoryPath / indexPath", () => {
    for (const scope of ["global", "claude-memory-mcp"]) {
      expect(parsePath(memoryPath(scope, "a-b"))).toEqual({ scope, name: "a-b", isIndex: false });
      expect(parsePath(indexPath(scope))).toEqual({ scope, name: null, isIndex: true });
    }
  });
});
