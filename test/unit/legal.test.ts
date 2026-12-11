import { describe, expect, it } from "vitest";
import { legalPage } from "../../src/web/legal";
import { page } from "../../src/web/html";

describe("/tos page", () => {
  const body = legalPage().html;
  it("has terms and privacy sections in Chinese and English", () => {
    for (const s of ['id="terms"', 'id="privacy"', "服務條款", "隱私權政策", "Terms of Service", "Privacy Policy"]) expect(body).toContain(s);
  });
  it("describes open sign-up and self-service deletion; no invites or passwords", () => {
    expect(body).not.toMatch(/邀請|invite|密碼雜湊|password hash|email \+ IP/i);
    expect(body).toContain('href="/account#danger"');
    for (const s of ["清除全部歷史", "重置全部記憶", "刪除整個帳號", "purge all history", "reset all memories", "delete the whole account"]) expect(body).toContain(s);
  });
  it("is indexable while other pages stay noindex", () => {
    expect(page("t", legalPage(), { index: true })).not.toContain("noindex");
    expect(page("t", legalPage())).toContain("noindex");
  });
});
