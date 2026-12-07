/**
 * Small WebCrypto helpers shared by the login code. Runs in Workers and in Node
 * (tests), both of which provide `crypto.subtle`.
 */

const enc = new TextEncoder();

export function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = "";
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("invalid base64url");
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64urlEncodeText(s: string): string {
  return b64url(enc.encode(s));
}
export function b64urlDecodeText(s: string): string {
  return new TextDecoder().decode(b64urlDecode(s));
}

export function randomBytes(n: number): Uint8Array {
  const u8 = new Uint8Array(n);
  crypto.getRandomValues(u8);
  return u8;
}

/** URL-safe random token with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
  return b64url(randomBytes(bytes));
}

export async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sha256B64url(s: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Constant-time comparison of two byte arrays (length is not secret). */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  return timingSafeEqualBytes(enc.encode(a), enc.encode(b));
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();

/** HMAC-SHA256 key derived from the secret and a purpose label (domain separation). */
function hmacKey(secret: string, purpose: string): Promise<CryptoKey> {
  const id = `${purpose}\u0000${secret}`;
  let k = hmacKeys.get(id);
  if (!k) {
    k = (async () => {
      const root = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const derived = await crypto.subtle.sign("HMAC", root, enc.encode(`claude-memory:${purpose}`));
      return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
    })();
    hmacKeys.set(id, k);
  }
  return k;
}

export async function hmacSign(secret: string, purpose: string, data: string): Promise<string> {
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret, purpose), enc.encode(data));
  return b64url(sig);
}

export async function hmacVerify(secret: string, purpose: string, data: string, sig: string): Promise<boolean> {
  let bytes: Uint8Array;
  try {
    bytes = b64urlDecode(sig);
  } catch {
    return false;
  }
  // crypto.subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", await hmacKey(secret, purpose), bytes, enc.encode(data));
}

/**
 * Signed, expiring JSON token: base64url(json).base64url(hmac). Used for cookies.
 * `purpose` separates keys so a token of one kind can never be accepted as another.
 */
export async function signToken(secret: string, purpose: string, payload: Record<string, unknown>, ttlSeconds: number, now = Date.now()): Promise<string> {
  const body = b64urlEncodeText(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds }));
  return `${body}.${await hmacSign(secret, purpose, body)}`;
}

export async function verifyToken<T extends object>(secret: string, purpose: string, token: string | null | undefined, now = Date.now()): Promise<T | null> {
  if (!token) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!(await hmacVerify(secret, purpose, body, sig))) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(b64urlDecodeText(body));
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const exp = (payload as { exp?: unknown }).exp;
  if (typeof exp !== "number" || exp * 1000 <= now) return null;
  return payload as T;
}

// ---------------------------------------------------------------------------
// Passwords

/**
 * Cloudflare Workers reject PBKDF2 with more than 100,000 iterations
 * ("iteration counts above 100000 are not supported"), so this is the maximum.
 * The count is stored per identity so it can be raised later.
 */
export const PBKDF2_ITERATIONS = 100_000;
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 256;

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password.normalize("NFC")), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): Promise<PasswordHash> {
  const salt = randomBytes(16);
  const hash = await pbkdf2(password, salt, iterations);
  return { hash: b64url(hash), salt: b64url(salt), iterations };
}

export async function verifyPassword(password: string, stored: PasswordHash): Promise<boolean> {
  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = b64urlDecode(stored.salt);
    expected = b64urlDecode(stored.hash);
  } catch {
    return false;
  }
  if (!Number.isInteger(stored.iterations) || stored.iterations < 1 || stored.iterations > PBKDF2_ITERATIONS) return false;
  const actual = await pbkdf2(password, salt, stored.iterations);
  return timingSafeEqualBytes(actual, expected);
}

/** A fixed hash used to spend the same time when the account does not exist. */
let dummy: Promise<PasswordHash> | null = null;
export async function burnPasswordTime(password: string): Promise<void> {
  dummy ??= hashPassword("dummy-password-for-timing");
  await verifyPassword(password, await dummy);
}

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `密碼至少需要 ${MIN_PASSWORD_LENGTH} 個字元。`;
  if (password.length > MAX_PASSWORD_LENGTH) return `密碼最多 ${MAX_PASSWORD_LENGTH} 個字元。`;
  return null;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isPlausibleEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
