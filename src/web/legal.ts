import { html, type Raw } from "./html";

/** Public terms of service + privacy policy (/tos; /privacy redirects to /tos#privacy). */
export const LEGAL_UPDATED = "2026-12-11";
export const REPO_URL = "https://github.com/Cojad/claude-memory-mcp";
const REPO = REPO_URL;

export function legalPage(): Raw {
  return html`
<img class="brandlogo" src="/favicon.svg" alt="" width="64" height="64">
<h1>服務條款與隱私權政策<br><small>Terms of Service &amp; Privacy Policy</small></h1>
<p class="muted">最後更新 Last updated: ${LEGAL_UPDATED}</p>

<div class="card" id="terms">
<h2>服務條款</h2>
<ol>
<li>Claude 記憶 (Cojad Cloud Memory) 是個人維運的實驗性服務, 讓你的 Claude 在不同環境共用記憶。免費提供, 用 GitHub 或 Google 登入即可註冊; 每個帳號有儲存上限。建議 fork 後自架。</li>
<li>服務「現狀」提供, 不保證不中斷或不遺失資料; 重要內容請自行用 zip 匯出備份。</li>
<li>不得存放秘密 (密碼、token、金鑰)、違法內容或他人的個人資料; 不得濫用或攻擊服務。</li>
<li>違反條款的帳號可能被停用。條款可能更新, 更新後繼續使用即視為同意。</li>
<li>本服務不是 Anthropic 官方服務。程式碼以 MIT 授權開源: <a href="${REPO}">${REPO}</a></li>
</ol>
<h2>Terms of Service</h2>
<ol>
<li>Claude Memory (Cojad Cloud Memory) is an experimental, personally run service that lets your Claude share memory across environments. Free; sign up by signing in with GitHub or Google; each account has a storage quota. Forking and self-hosting is encouraged.</li>
<li>Provided "as is", with no guarantee of uptime or against data loss; export a zip backup of anything important.</li>
<li>Do not store secrets (passwords, tokens, keys), illegal content or other people's personal data; do not abuse or attack the service.</li>
<li>Accounts that break these terms may be disabled. The terms may change; continued use means you accept the update.</li>
<li>Not an official Anthropic service. The code is open source under the MIT license: <a href="${REPO}">${REPO}</a></li>
</ol>
</div>

<div class="card" id="privacy">
<h2>隱私權政策</h2>
<ul>
<li><b>收集什麼</b>: GitHub / Google 登入時取得的帳號 ID、email 與名稱 (作為帳號的顯示名稱與 email)、你存的記憶內容與版本紀錄、分工模式設定、登入 session 與 OAuth 權杖。不使用也不儲存密碼。</li>
<li><b>用途</b>: 只用來提供服務 (登入、讓你的 Claude 讀寫你的記憶)。不賣資料、不放廣告、不做追蹤分析; 只使用登入必要的 cookie。</li>
<li><b>存放</b>: 資料存放在 Cloudflare (D1、KV、Workers 紀錄)。登入時會經過你選擇的 GitHub 或 Google。</li>
<li><b>誰看得到</b>: 只有你和你授權的 Claude 應用程式。維運者只在維護或排除問題時必要地存取。</li>
<li><b>刪除</b>: 記憶可隨時刪除或匯出; 刪除的記憶會留在版本紀錄。在 <a href="/account#danger">帳號頁</a>可以自己清除全部歷史、重置全部記憶, 或刪除整個帳號 (永久刪除所有資料並撤銷已授權的應用程式)。</li>
</ul>
<h2>Privacy Policy</h2>
<ul>
<li><b>What we collect</b>: your GitHub / Google account ID, email and name when you sign in (used as your display name and email); the memories you save and their version history; your memory-mode settings; login sessions and OAuth tokens. No passwords are used or stored.</li>
<li><b>Why</b>: only to run the service (sign-in, letting your Claude read and write your memories). No selling, no ads, no tracking or analytics; only cookies needed for sign-in.</li>
<li><b>Where</b>: stored on Cloudflare (D1, KV, Workers logs). Sign-in goes through GitHub or Google if you choose them.</li>
<li><b>Who can see it</b>: you and the Claude apps you authorize. The operator accesses data only when needed for maintenance or troubleshooting.</li>
<li><b>Deletion</b>: delete or export memories at any time; deleted memories stay in the version history. On the <a href="/account#danger">account page</a> you can purge all history, reset all memories, or delete the whole account (permanently deletes all data and revokes authorized apps).</li>
</ul>
</div>`;
}
