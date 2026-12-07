import { describe, expect, it } from "vitest";
import {
  buildIndex,
  normalizeMemory,
  parseMemoryFile,
  serializeMemory,
  titleFromName,
  validateMemory,
} from "../../src/memory/format";
import { DEFAULT_INDEX_LIMITS, type IndexEntry, type Memory, type ParseResult } from "../../src/memory/types";

const SHIP: Memory = {
  name: "ship-flow",
  description: "「ship」先給 commit summary 審查, 「ship!」直接 commit/merge/deploy",
  type: "feedback",
  modified: "2026-12-07T21:30:00Z",
  body:
    "使用者說「ship」時, 先給 commit summary 審查, 不要先 commit; 使用者回 go / ok 後才 commit、merge、deploy。\n" +
    "使用者說「ship!」時, 視同已同意, 直接 commit、merge、deploy。沒說 ship 不要 commit。",
  why: "使用者要在 commit 前審查 commit summary (2026-12-07 曾因先 commit 被提醒)。",
  howToApply: "任何 repo 的 commit / merge / deploy 前都先看使用者有沒有說 ship。",
  related: ["artifact-edit-confirm"],
};

const SHIP_FILE = `---
name: ship-flow
description: 「ship」先給 commit summary 審查, 「ship!」直接 commit/merge/deploy
modified: 2026-12-07T21:30:00Z
metadata:
  type: feedback
---

使用者說「ship」時, 先給 commit summary 審查, 不要先 commit; 使用者回 go / ok 後才 commit、merge、deploy。
使用者說「ship!」時, 視同已同意, 直接 commit、merge、deploy。沒說 ship 不要 commit。

**Why:** 使用者要在 commit 前審查 commit summary (2026-12-07 曾因先 commit 被提醒)。
**How to apply:** 任何 repo 的 commit / merge / deploy 前都先看使用者有沒有說 ship。

相關: [[artifact-edit-confirm]]
`;

function ok(r: ParseResult): Memory {
  if (!r.ok) throw new Error("parse failed: " + JSON.stringify(r.errors));
  return r.memory;
}
function errs(r: ParseResult) {
  if (r.ok) throw new Error("expected parse failure");
  return r.errors;
}
const fields = (r: ParseResult) => errs(r).map((e) => e.field);

describe("serializeMemory", () => {
  it("produces the canonical native file (PLAN section 3 example)", () => {
    expect(serializeMemory(SHIP)).toBe(SHIP_FILE);
  });
  it("omits modified, Why/How and related when absent", () => {
    const m: Memory = { name: "user-role", description: "後端工程師", type: "user", body: "使用者是後端工程師。", related: [] };
    expect(serializeMemory(m)).toBe(
      "---\nname: user-role\ndescription: 後端工程師\nmetadata:\n  type: user\n---\n\n使用者是後端工程師。\n",
    );
  });
  it.each([
    ["key: value inside", '"key: value inside"'],
    ["issue #12 fixed", '"issue #12 fixed"'],
    [" leading space", '" leading space"'],
    ["trailing space ", '"trailing space "'],
    ["- starts with dash", '"- starts with dash"'],
    ["[bracket", '"[bracket"'],
    ["*star", '"*star"'],
    ['"quoted" word', '"\\"quoted\\" word"'],
    ["'single", "\"'single\""],
    ["ends with colon:", '"ends with colon:"'],
    ["true", '"true"'],
    ["123", '"123"'],
    ["back\\slash \"x\": y", '"back\\\\slash \\"x\\": y"'],
    ["plain: no-space-after-colon is fine? no", '"plain: no-space-after-colon is fine? no"'],
    ["a:b ok", "a:b ok"],
    ["中文描述, 沒有特殊字元", "中文描述, 沒有特殊字元"],
  ])("quotes description %j as %s", (desc, yaml) => {
    const m: Memory = { name: "x", description: desc, type: "user", body: "b", related: [] };
    const text = serializeMemory(m);
    expect(text).toContain(`\ndescription: ${yaml}\n`);
    expect(ok(parseMemoryFile(text, "x.md")).description).toBe(desc);
  });
});

describe("round trip", () => {
  const samples: Memory[] = [
    SHIP,
    { name: "user-role", description: "role", type: "user", body: "Body.", related: [] },
    {
      name: "proj-x",
      description: "Deadline: 2027-01-01 # hard",
      type: "project",
      body: "# Heading\n\n- item [[a-b]]\n- item two\n\n```sh\nif [[ -f x ]]; then echo; fi\n```",
      why: "because",
      howToApply: "do it",
      related: ["a-b", "c-d"],
    },
    {
      name: "ref-1",
      description: "dashboard",
      type: "reference",
      body: "https://example.com/dash\n\n\nmultiple blanks kept",
      related: ["x", "y", "z"],
    },
    { name: "u", description: "with why on a user memory", type: "user", body: "b", why: "w", related: [] },
  ];
  for (const m of samples) {
    it(`round-trips ${m.name}`, () => {
      expect(validateMemory(m)).toEqual([]);
      const text = serializeMemory(m);
      expect(ok(parseMemoryFile(text, `${m.name}.md`))).toEqual(normalizeMemory(m));
      expect(normalizeMemory(m)).toEqual(m);
      // Idempotent: serialize(parse(serialize(m))) === serialize(m)
      expect(serializeMemory(ok(parseMemoryFile(text, `${m.name}.md`)))).toBe(text);
    });
  }
  it("normalizes whitespace and merges inline links into related", () => {
    const m: Memory = {
      name: "n",
      description: "d",
      type: "feedback",
      body: "\n\n  see [[b-b]] and [[a-a]]  \n\n",
      why: "  w  ",
      howToApply: " h ",
      related: ["a-a", "c-c", "c-c"],
    };
    const n = normalizeMemory(m);
    expect(n).toEqual({
      name: "n",
      description: "d",
      type: "feedback",
      body: "  see [[b-b]] and [[a-a]]",
      why: "w",
      howToApply: "h",
      related: ["b-b", "a-a", "c-c"],
    });
    expect(ok(parseMemoryFile(serializeMemory(m), "n.md"))).toEqual(n);
  });
});

describe("parseMemoryFile variants", () => {
  it("parses the canonical example", () => {
    expect(ok(parseMemoryFile(SHIP_FILE, "ship-flow.md"))).toEqual(SHIP);
  });
  it("accepts CRLF, BOM and a path as filename", () => {
    const text = "﻿" + SHIP_FILE.replace(/\n/g, "\r\n");
    expect(ok(parseMemoryFile(text, "global/ship-flow.md"))).toEqual(SHIP);
  });
  it("accepts legacy top-level type and quoted scalars", () => {
    const text = `---\nname: 'a-b'\ndescription: "say \\"hi\\": now"\ntype: user\n---\nhello\n`;
    expect(ok(parseMemoryFile(text, "a-b.md"))).toEqual({
      name: "a-b",
      description: 'say "hi": now',
      type: "user",
      body: "hello",
      related: [],
    });
  });
  it("single-quoted '' escape", () => {
    const text = `---\nname: a\ndescription: 'it''s fine'\nmetadata:\n  type: user\n---\nx\n`;
    expect(ok(parseMemoryFile(text, "a.md")).description).toBe("it's fine");
  });
  it("accepts same type in both places, ignores unknown keys and comments", () => {
    const text = `---\n# comment\nname: a\ndescription: d\ntype: user\nextra: whatever\nmetadata:\n  type: user\n  other: 1\n\n---\nx\n`;
    expect(ok(parseMemoryFile(text, "a.md")).type).toBe("user");
  });
  it("extracts Why/How with trailing whitespace and **Why**: variant, anywhere in body", () => {
    const text = `---\nname: a\ndescription: d\nmetadata:\n  type: feedback\n---\n\nfirst\n\n**Why**: because   \n\nmiddle\n**How to apply:**   do this\t\nlast\n`;
    const m = ok(parseMemoryFile(text, "a.md"));
    expect(m.why).toBe("because");
    expect(m.howToApply).toBe("do this");
    expect(m.body).toBe("first\n\nmiddle\nlast");
  });
  it("collects inline and trailing related links, dedupes, keeps order", () => {
    const text = `---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\nsee [[x-y]] and [[z]] and [[x-y]]\n\n相關: [[z]] [[q]]\n`;
    const m = ok(parseMemoryFile(text, "a.md"));
    expect(m.related).toEqual(["x-y", "z", "q"]);
    expect(m.body).toBe("see [[x-y]] and [[z]] and [[x-y]]");
  });
  it("accepts full-width colon and English Related: prefix", () => {
    const t1 = `---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\nbody\n相關：[[x]]\n`;
    const t2 = `---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\nbody\n\nRelated: [[x]] [[y]]\n\n`;
    expect(ok(parseMemoryFile(t1, "a.md"))).toMatchObject({ body: "body", related: ["x"] });
    expect(ok(parseMemoryFile(t2, "a.md"))).toMatchObject({ body: "body", related: ["x", "y"] });
  });
  it("keeps a 相關 line that is not last, and ignores non-slug [[...]]", () => {
    const text = `---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\n相關: [[x]]\nmore text [[Not A Slug]]\n`;
    const m = ok(parseMemoryFile(text, "a.md"));
    expect(m.body).toBe("相關: [[x]]\nmore text [[Not A Slug]]");
    expect(m.related).toEqual(["x"]);
  });
  it("ignores frontmatter-looking lines in body", () => {
    const text = `---\nname: a\ndescription: d\nmetadata:\n  type: user\n---\nfoo\n---\nbar: baz\n`;
    expect(ok(parseMemoryFile(text, "a.md")).body).toBe("foo\n---\nbar: baz");
  });
  it("handles empty frontmatter close at EOF (body empty → error)", () => {
    expect(fields(parseMemoryFile(`---\nname: a\ndescription: d\nmetadata:\n  type: user\n---`, "a.md"))).toEqual(["body"]);
  });
});

describe("parseMemoryFile errors", () => {
  const base = (fm: string, body = "x") => `---\n${fm}\n---\n${body}\n`;
  it("no frontmatter", () => expect(fields(parseMemoryFile("hello", "a.md"))).toEqual(["frontmatter"]));
  it("unclosed frontmatter", () =>
    expect(fields(parseMemoryFile("---\nname: a\n", "a.md"))).toEqual(["frontmatter"]));
  it.each([
    ["unparseable line", "name: a\njust text"],
    ["block scalar", "name: a\ndescription: >\n  folded"],
    ["literal block", "name: a\ndescription: |"],
    ["flow seq", "name: a\ndescription: [a, b]"],
    ["duplicate key", "name: a\nname: b"],
    ["duplicate nested key", "name: a\nmetadata:\n  type: user\n  type: user"],
    ["deep nesting", "name: a\nmetadata:\n  inner:\n    type: user"],
    ["indent without parent", "name: a\n  type: user"],
    ["list item", "name: a\ntags:\n  - x"],
    ["unterminated quote", 'name: a\ndescription: "abc'],
    ["text after quote", 'name: a\ndescription: "abc" def'],
    ["bad escape", 'name: a\ndescription: "a\\qb"'],
    ["lone single quote", "name: a\ndescription: 'it's'"],
    ["metadata scalar", "name: a\ndescription: d\nmetadata: user"],
    ["no space after colon", "name:a"],
  ])("%s", (_label, fm) => {
    expect(fields(parseMemoryFile(base(fm), "a.md"))).toContain("frontmatter");
  });
  it("type mismatch between metadata.type and type", () => {
    expect(fields(parseMemoryFile(base("name: a\ndescription: d\ntype: user\nmetadata:\n  type: project"), "a.md"))).toEqual([
      "type",
    ]);
  });
  it("runs validation (name vs filename, missing fields, why/how, secrets)", () => {
    const e = fields(parseMemoryFile(base("name: a\nmetadata:\n  type: feedback", "pw: x\npassword=hunter22"), "b.md"));
    expect(e).toEqual(expect.arrayContaining(["name", "description", "why", "how_to_apply", "secret"]));
  });
  it("duplicate Why line is rejected (second one would stay in body)", () => {
    const text = base("name: a\ndescription: d\nmetadata:\n  type: user", "x\n**Why:** one\n**Why:** two");
    expect(fields(parseMemoryFile(text, "a.md"))).toEqual(["body"]);
  });
});

describe("validateMemory", () => {
  const valid: Memory = { name: "a-b", description: "d", type: "user", body: "b", related: [] };
  const v = (patch: Partial<Memory>, filename?: string) =>
    validateMemory({ ...valid, ...patch }, filename).map((e) => e.field);

  it("accepts a valid memory", () => {
    expect(validateMemory(valid)).toEqual([]);
    expect(validateMemory(valid, "a-b.md")).toEqual([]);
    expect(validateMemory(SHIP, "global/ship-flow.md")).toEqual([]);
  });
  it.each(["", "A-b", "a_b", "a--b", "-a", "a-", "a b", "中文", "a".repeat(65), "memory"])("rejects name %j", (name) =>
    expect(v({ name })).toContain("name"),
  );
  it("accepts 64-char name", () => expect(v({ name: "a".repeat(64) })).toEqual([]));
  it("name must equal filename", () => {
    expect(v({}, "other.md")).toEqual(["name"]);
    expect(v({}, "a-b.txt")).toEqual(["path"]);
  });
  it("description rules", () => {
    expect(v({ description: "" })).toEqual(["description"]);
    expect(v({ description: "   " })).toEqual(["description"]);
    expect(v({ description: "a\nb" })).toEqual(["description"]);
    expect(v({ description: "x".repeat(150) })).toEqual([]);
    expect(v({ description: "x".repeat(151) })).toEqual(["description"]);
  });
  it("type must be known", () => {
    expect(v({ type: "other" as never })).toEqual(["type"]);
    expect(v({ type: "" as never })).toEqual(["type"]);
  });
  it.each(["feedback", "project"] as const)("%s requires why and howToApply", (type) => {
    expect(v({ type })).toEqual(["why", "how_to_apply"]);
    expect(v({ type, why: "w" })).toEqual(["how_to_apply"]);
    expect(v({ type, why: " ", howToApply: "h" })).toEqual(["why"]);
    expect(v({ type, why: "w", howToApply: "h" })).toEqual([]);
  });
  it("why/how must be single line", () => {
    expect(v({ why: "a\nb" })).toEqual(["why"]);
    expect(v({ howToApply: "a\nb" })).toEqual(["how_to_apply"]);
  });
  it("body rules", () => {
    expect(v({ body: "" })).toEqual(["body"]);
    expect(v({ body: " \n " })).toEqual(["body"]);
    expect(v({ body: "x\n**Why:** y" })).toEqual(["body"]);
    expect(v({ body: "x\n**How to apply:** y" })).toEqual(["body"]);
    expect(v({ body: "x\n\n相關: [[y]]\n" })).toEqual(["body"]);
  });
  it("related entries must be valid names", () => {
    expect(v({ related: ["ok-name"] })).toEqual([]);
    expect(v({ related: ["Bad Name"] })).toEqual(["related"]);
    expect(v({ related: ["memory"] })).toEqual(["related"]);
  });
  it("detects secrets in every text field with a clear message", () => {
    const secret = "password=hunter22";
    for (const patch of [{ description: secret }, { body: secret }, { why: secret }, { howToApply: secret }] as Partial<Memory>[]) {
      const e = validateMemory({ ...valid, ...patch });
      expect(e.map((x) => x.field)).toEqual(["secret"]);
      expect(e[0]!.message).toContain("秘密不能存進記憶");
      expect(e[0]!.message).toContain("keyword-assignment");
      expect(e[0]!.message).not.toContain("hunter22");
    }
  });
});

describe("buildIndex", () => {
  const e = (name: string, type: IndexEntry["type"], updatedAt: string, description = `desc ${name}`): IndexEntry => ({
    name,
    type,
    updatedAt,
    description,
  });

  it("empty → empty string", () => {
    expect(buildIndex([])).toEqual({ content: "", omitted: 0 });
  });
  it("titles", () => {
    expect(titleFromName("ship-flow")).toBe("Ship flow");
    expect(titleFromName("a")).toBe("A");
    expect(titleFromName("2026-plan")).toBe("2026 plan");
  });
  it("formats lines and orders by type then newest first", () => {
    const { content, omitted } = buildIndex([
      e("ref-a", "reference", "2026-12-01T00:00:00Z"),
      e("proj-old", "project", "2026-01-01T00:00:00Z"),
      e("proj-new", "project", "2026-12-01T00:00:00Z"),
      e("fb-a", "feedback", "2026-06-01T00:00:00Z"),
      e("user-b", "user", "2026-02-01T00:00:00Z"),
      e("user-a", "user", "2026-02-01T00:00:00Z"),
    ]);
    expect(omitted).toBe(0);
    expect(content).toBe(
      [
        "- [User a](user-a.md) — desc user-a",
        "- [User b](user-b.md) — desc user-b",
        "- [Fb a](fb-a.md) — desc fb-a",
        "- [Proj new](proj-new.md) — desc proj-new",
        "- [Proj old](proj-old.md) — desc proj-old",
        "- [Ref a](ref-a.md) — desc ref-a",
        "",
      ].join("\n"),
    );
  });
  it("truncates long lines (incl. CJK) to maxLineChars with …", () => {
    const { content } = buildIndex([e("long", "user", "2026-01-01T00:00:00Z", "長".repeat(300))]);
    const line = content.trimEnd();
    expect(line.length).toBe(150);
    expect(line.endsWith("…")).toBe(true);
  });
  it("does not split surrogate pairs when truncating", () => {
    const { content } = buildIndex([e("emoji", "user", "2026-01-01T00:00:00Z", "😀".repeat(200))], {
      ...DEFAULT_INDEX_LIMITS,
      maxLineChars: 40,
    });
    const line = content.trimEnd();
    expect(line.length).toBeLessThanOrEqual(40);
    expect(() => encodeURIComponent(line)).not.toThrow(); // throws on lone surrogates
  });
  it("collapses newlines in descriptions", () => {
    expect(buildIndex([e("a", "user", "", "x\ny")]).content).toBe("- [A](a.md) — x y\n");
  });

  it("500 entries with long CJK descriptions stay within limits", () => {
    const types = ["reference", "project", "feedback", "user"] as const;
    const entries = Array.from({ length: 500 }, (_, i) =>
      e(
        `memory-${String(i).padStart(3, "0")}`,
        types[i % 4]!,
        new Date(Date.UTC(2026, 0, 1) + i * 3600_000).toISOString(),
        "這是一段很長的中文描述, 用來測試索引的位元組上限與每行字元上限。".repeat(5),
      ),
    );
    const { content, omitted } = buildIndex(entries);
    const lines = content.trimEnd().split("\n");
    const bytes = new TextEncoder().encode(content).length;
    expect(bytes).toBeLessThanOrEqual(25 * 1024);
    expect(lines.length).toBeLessThanOrEqual(200);
    expect(lines.every((l) => l.length <= 150)).toBe(true);
    expect(omitted).toBe(500 - (lines.length - 1));
    expect(lines.at(-1)).toBe(`- 其餘 ${omitted} 條請用 recall 搜尋`);
    // CJK lines are ~3 bytes/char, so bytes (not lines) are the binding limit here.
    expect(lines.length).toBeLessThan(200);
    // Highest priority kept: all user entries first, newest first.
    expect(lines[0]).toContain("(memory-499.md)");
    expect(lines[1]).toContain("(memory-495.md)");
  });

  it("500 short entries are limited by maxLines (footer counted)", () => {
    const entries = Array.from({ length: 500 }, (_, i) => e(`m-${i}`, "user", new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), "d"));
    const { content, omitted } = buildIndex(entries);
    const lines = content.trimEnd().split("\n");
    expect(lines.length).toBe(200);
    expect(omitted).toBe(301);
    expect(lines.at(-1)).toBe("- 其餘 301 條請用 recall 搜尋");
    expect(lines[0]).toContain("(m-499.md)");
  });

  it("exactly at the limit: no footer", () => {
    const entries = Array.from({ length: 200 }, (_, i) => e(`m-${i}`, "user", "2026-01-01T00:00:00Z", "d"));
    const r = buildIndex(entries);
    expect(r.omitted).toBe(0);
    expect(r.content.trimEnd().split("\n")).toHaveLength(200);
  });

  it("respects custom byte limits exactly", () => {
    const entries = Array.from({ length: 10 }, (_, i) => e(`m-${i}`, "user", "2026-01-01T00:00:00Z", "x"));
    const oneLine = new TextEncoder().encode("- [M 0](m-0.md) — x\n").length;
    const footer = new TextEncoder().encode("- 其餘 7 條請用 recall 搜尋\n").length;
    const r = buildIndex(entries, { maxLines: 100, maxBytes: oneLine * 3 + footer, maxLineChars: 150 });
    expect(r.omitted).toBe(7);
    expect(new TextEncoder().encode(r.content).length).toBe(oneLine * 3 + footer);
  });

  it("does not mutate the input", () => {
    const entries = [e("b", "reference", "2026-01-01T00:00:00Z"), e("a", "user", "2026-01-01T00:00:00Z")];
    const copy = structuredClone(entries);
    buildIndex(entries);
    expect(entries).toEqual(copy);
  });
});
