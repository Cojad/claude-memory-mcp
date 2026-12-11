import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOGO_SVG } from "../../src/web/logo";

describe("logo", () => {
  it("src/web/logo.ts matches assets/logo.svg", () => {
    expect(LOGO_SVG.trim()).toBe(readFileSync("assets/logo.svg", "utf8").trim());
  });
  it("is a self-contained SVG (no external references or scripts)", () => {
    expect(LOGO_SVG).toMatch(/^<svg /);
    expect(LOGO_SVG).not.toMatch(/<script|href=|url\((?!#)/i);
  });
});
