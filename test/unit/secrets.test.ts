import { describe, expect, it } from "vitest";
import { detectSecrets, maskSecret, shannonEntropy } from "../../src/memory/secrets";

// Fixtures are assembled at runtime so the repo never contains secret-shaped literals
// (keeps GitHub push protection and other scanners quiet).
const j = (...parts: string[]) => parts.join("");
const rep = (s: string, n: number) => s.repeat(n);
const RANDOM40 = j("Zq7Kp2Lm9", "Xv4Bn8Rt1", "Yw6Hs3Jd5", "Fg0Ce7Ua2", "Qo9T");
const RANDOM32 = RANDOM40.slice(0, 32);

const rules = (text: string) => detectSecrets(text).map((f) => f.rule);

describe("detectSecrets: known formats", () => {
  const cases: [string, string][] = [
    ["aws-access-key", j("AKIA", "IOSFODNN7", "EXAMPLE")],
    ["aws-access-key", j("ASIA", "Y34FZKBOK", "MUTVV7A")],
    ["github-token", j("ghp_", rep("a1B2", 9))],
    ["github-token", j("gho_", rep("c3D4", 9))],
    ["github-token", j("ghu_", rep("e5F6", 9))],
    ["github-token", j("ghs_", rep("g7H8", 9))],
    ["github-token", j("ghr_", rep("i9J0", 9))],
    ["github-token", j("github_pat_", "11ABCDEFG0", rep("aB3_", 15))],
    ["openai-key", j("sk-", rep("Ab3d", 12))],
    ["openai-key", j("sk-proj-", rep("Xy9_", 12))],
    ["anthropic-key", j("sk-ant-", "api03-", rep("Qw8E", 20))],
    ["slack-token", j("xoxb-", "1234567890-", "abcdefABCDEF1234")],
    ["slack-token", j("xoxp-", "1234567890-", "zzzzzz")],
    ["private-key", j("-----BEGIN ", "RSA PRIVATE KEY-----")],
    ["private-key", j("-----BEGIN ", "OPENSSH PRIVATE KEY-----")],
    ["private-key", j("-----BEGIN ", "PRIVATE KEY-----")],
    ["jwt", j("eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")],
    ["npm-token", j("npm_", rep("Ab12", 9))],
    ["google-api-key", j("AIza", "SyD", rep("x9Y_", 8))],
    ["stripe-key", j("sk_", "live_", rep("4eC3", 6))],
    ["stripe-key", j("rk_", "live_", rep("9zZ1", 6))],
    ["url-credentials", j("https://", "alice:", "s3cr3tPw", "@db.example.com/x")],
    ["url-credentials", j("postgres://", "admin:", "hunter22", "@10.0.0.1:5432/db")],
  ];
  for (const [rule, secret] of cases) {
    it(`${rule}: ${secret.slice(0, 12)}…`, () => {
      const found = detectSecrets(`請記住這個: ${secret} 謝謝`);
      expect(found.map((f) => f.rule)).toContain(rule);
      for (const f of found) {
        expect(f.excerpt.endsWith("…")).toBe(true);
        expect(f.excerpt.length).toBeLessThan(Math.max(12, secret.length / 2));
        // The excerpt never contains the full secret.
        expect(f.excerpt).not.toContain(secret);
      }
    });
  }

  it("reports a known-format secret only once (no duplicate high-entropy finding)", () => {
    const tok = j("ghp_", rep("a1B2", 9));
    expect(detectSecrets(tok)).toHaveLength(1);
  });

  it("finds multiple secrets", () => {
    const text = `${j("AKIA", "IOSFODNN7", "EXAMPLE")} and ${j("npm_", rep("Ab12", 9))}`;
    expect(rules(text).sort()).toEqual(["aws-access-key", "npm-token"]);
  });
});

describe("detectSecrets: keyword assignment", () => {
  const positives = [
    "password: hunter22",
    "Password=hunter22",
    'passwd = "correct-horse"',
    "pwd: Tr0ub4dor",
    "secret: abcdef123",
    "client_secret=abc123xyz",
    "client-secret: abc123xyz",
    "token: abcdef1234",
    "GITHUB_TOKEN=abcdef1234",
    "api_key: abcdef1234",
    "apiKey=abcdef1234",
    "API-KEY: abcdef1234",
    "access_key = AbCdEf12",
    'secret_key: "qwerty12"',
    "`token`: zz9988xx",
    "db password: 12345678",
  ];
  for (const text of positives) {
    it(`flags ${JSON.stringify(text)}`, () => {
      const f = detectSecrets(text);
      expect(f.map((x) => x.rule)).toContain("keyword-assignment");
      const kw = f.find((x) => x.rule === "keyword-assignment")!;
      expect(kw.excerpt).toMatch(/=.{1,4}…$/);
    });
  }

  const negatives = [
    "password: <your-password>",
    "password: ***",
    "password: ********",
    "token: xxx",
    "token: xxxxxxxx",
    "token: your-token-here",
    "api_key: ${API_KEY}",
    "token: ${{ secrets.GITHUB_TOKEN }}",
    "token: $GITHUB_TOKEN",
    "token: %TOKEN%",
    "api_key: process.env.API_KEY",
    "token: GITHUB_TOKEN",
    "password: changeme-placeholder",
    "token: 12", // too short
    "secret: abc", // too short
    "max token: 200000",
    "max_tokens=4096",
    "tokens: 128000",
    "secretary: Johnny Appleseed",
    "pwd: /home/user/claude-memory-mcp",
    "token: https://example.com/docs/tokens",
    "secret: 秘密不能存進記憶, 請在 Cloudflare 介面設定",
    "password: 請使用者自己在 GitHub 介面設定",
    "token: true",
    "The secret is to ask first.",
    "Store the token in Cloudflare secrets, never in memory.",
  ];
  for (const text of negatives) {
    it(`does not flag ${JSON.stringify(text)}`, () => {
      expect(detectSecrets(text)).toEqual([]);
    });
  }
});

describe("detectSecrets: high entropy", () => {
  it("flags a random 40-char token", () => {
    expect(rules(`value ${RANDOM40} end`)).toEqual(["high-entropy"]);
  });
  it("flags a random 32-char token", () => {
    expect(rules(RANDOM32)).toEqual(["high-entropy"]);
  });
  it("flags a random lowercase+digit token", () => {
    expect(rules(RANDOM40.toLowerCase())).toEqual(["high-entropy"]);
  });
  it("flags a base64 blob with + and /", () => {
    expect(rules("Zq7K+p2Lm9Xv/4Bn8Rt1Yw6Hs3Jd5Fg0Ce7Ua2==")).toEqual(["high-entropy"]);
  });
  it("does not flag tokens shorter than 32 chars", () => {
    expect(detectSecrets(RANDOM40.slice(0, 31))).toEqual([]);
  });
  it("masks the excerpt", () => {
    const [f] = detectSecrets(RANDOM40);
    expect(f?.excerpt).toBe(RANDOM40.slice(0, 4) + "…");
  });
  it("entropy helper", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("abcd")).toBeCloseTo(2);
  });
  it("maskSecret keeps at most 4 chars and fewer for short values", () => {
    expect(maskSecret("abcdefghijklmnop")).toBe("abcd…");
    expect(maskSecret("abcdef")).toBe("a…");
  });
});

describe("detectSecrets: negatives", () => {
  const negatives: [string, string][] = [
    ["40-hex git SHA", "commit 3f786850e387550fdab836ed7e6dc881de23001b fixed it"],
    ["64-hex SHA-256", "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"],
    ["sha256: prefixed digest", "image@sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"],
    ["32-hex MD5", "md5 d41d8cd98f00b204e9800998ecf8427e"],
    ["UUID", "id 123e4567-e89b-12d3-a456-426614174000"],
    ["ULID", "id 01ARZ3NDEKTSV4RRFFQ69G5FAV"],
    ["URL", "see https://github.com/Cojad/claude-memory-mcp/blob/main/doc/PLAN.md#section-3"],
    ["URL with doc id", "https://docs.google.com/document/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit"],
    ["URL with user only", "ssh://git@github.com/Cojad/claude-memory-mcp.git"],
    ["URL with placeholder creds", "https://user:<password>@example.com"],
    ["scp-style git remote", "git@github.com:Cojad/claude-memory-mcp.git"],
    ["Chinese sentence", "使用者說「ship」時, 先給 commit summary 審查, 不要先 commit; 使用者回 go / ok 後才 commit、merge、deploy。"],
    ["English sentence", "Always ask before modifying the same artifact a second time, because the user wants control."],
    ["kebab slug", "claude-memory-mcp-feedback-ship-flow-commit-summary-review-2026-12-07"],
    ["file path", "/home/user/claude-memory-mcp/src/memory/format-and-validation-helpers.ts"],
    ["windows path", "C:\\Users\\admin\\.claude\\projects\\C--code-2026\\memory\\"],
    ["noreply email", "Co-Authored-By: Cojad <5554735+Cojad@users.noreply.github.com>"],
    ["CamelCase identifier", "useCallbackWithDependenciesArrayForPerformance"],
    ["identifier with year", "ConsolidateMemoryFilesAcrossEnvironments2026"],
    ["env var assignment of flags", "NODE_OPTIONS=--max-old-space-size=4096"],
    ["sk- kebab word", "use sk-learn-tutorial-for-beginners-guide"],
    ["markdown", "## 3. 檔案結構與格式\n\n- `name` 必須等於檔名, kebab-case。\n- [[artifact-edit-confirm]]"],
    ["ISO date", "modified: 2026-12-07T21:30:00Z"],
    ["shell test brackets", "if [[ -f ~/.claude/settings.json ]]; then echo ok; fi"],
  ];
  for (const [label, text] of negatives) {
    it(`does not flag ${label}`, () => {
      expect(detectSecrets(text)).toEqual([]);
    });
  }
});
