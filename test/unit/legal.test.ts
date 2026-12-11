import { describe, expect, it } from "vitest";
import { legalPage } from "../../src/web/legal";
import { page } from "../../src/web/html";

describe("/tos page", () => {
  const body = legalPage().html;
  it("has terms and privacy sections in Chinese and English", () => {
    for (const s of ['id="terms"', 'id="privacy"', "服務條款", "隱私權政策", "Terms of Service", "Privacy Policy"]) expect(body).toContain(s);
  });
  it("is indexable while other pages stay noindex", () => {
    expect(page("t", legalPage(), { index: true })).not.toContain("noindex");
    expect(page("t", legalPage())).toContain("noindex");
  });
});
