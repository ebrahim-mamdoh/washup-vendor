import "server-only";

import { randomBytes } from "node:crypto";

import type { StaffLoginResult, StaffLoginStatus } from "@/types/vendor/team";

import { MockApiError } from "../http";

/**
 * Sign-in for the Supabase data source.
 *
 * Production (default): Supabase Auth. Passwords never touch our database code:
 * login is Supabase's password grant (email for admins, phone for wash staff),
 * the Supabase access token is the API's Bearer token, and each request resolves
 * it to the auth user id (cached briefly). Profiles link through `user_id`
 * (admin_users / staff), filled by `npm run db:users:demo` or on invitation.
 *
 * Local development (`CARZEN_AUTH=local`, refused in production): there is no
 * Supabase Auth next to a local Postgres, so the demo password is accepted for
 * any active profile and sessions are kept in this process's memory.
 */
export type Identity = { kind: "supabase"; userId: string } | { kind: "local"; profileId: string };

const TOKEN_CACHE_MS = 60_000;
const SESSIONS_KEY = "__CARZEN_PG_SESSIONS__";
type Cache = { tokens: Map<string, { identity: Identity; until: number }>; local: Map<string, string> };
type GlobalWithCache = typeof globalThis & { [SESSIONS_KEY]?: Cache };

function cache(): Cache {
  const g = globalThis as GlobalWithCache;
  g[SESSIONS_KEY] ??= { tokens: new Map(), local: new Map() };
  return g[SESSIONS_KEY];
}

/** Most tokens kept in the validation cache; expired entries are dropped first, then the oldest (GAP-064). */
const TOKEN_CACHE_MAX = 2000;

function rememberToken(token: string, identity: Identity) {
  const tokens = cache().tokens;
  tokens.delete(token);
  tokens.set(token, { identity, until: Date.now() + TOKEN_CACHE_MS });
  if (tokens.size <= TOKEN_CACHE_MAX) return;
  const at = Date.now();
  for (const [k, v] of tokens) if (v.until <= at) tokens.delete(k);
  // Map keeps insertion order: the first keys are the oldest.
  for (const k of tokens.keys()) {
    if (tokens.size <= TOKEN_CACHE_MAX) break;
    tokens.delete(k);
  }
}

export function isLocalAuth(): boolean {
  if (process.env.CARZEN_AUTH !== "local") return false;
  if (process.env.NODE_ENV === "production") {
    throw new Error("CARZEN_AUTH=local is for local development only and is refused in production");
  }
  return true;
}

function supabaseEnv() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY are required for Supabase Auth");
  return { url, key };
}

/**
 * Checks a password. Returns the session token + identity, or null when the
 * credentials are wrong. `localProfileId` is the profile the caller already
 * matched by email/phone (used only in local mode).
 */
/**
 * A signed-in session: the Bearer token, the refresh token that renews it and
 * its lifetime in seconds (null: does not expire — local auth).
 */
export type Session = { token: string; refreshToken: string; expiresIn: number | null; identity: Identity };

type SupabaseTokenBody = { access_token: string; refresh_token: string; expires_in?: number; user: { id: string } };

function toSession(body: SupabaseTokenBody): Session {
  const identity: Identity = { kind: "supabase", userId: body.user.id };
  rememberToken(body.access_token, identity);
  return { token: body.access_token, refreshToken: body.refresh_token, expiresIn: body.expires_in ?? null, identity };
}

type GrantResult = { session: Session | null; phoneDisabled: boolean };

async function passwordGrant(
  credentials: { email: string } | { phone: string },
  password: string,
  localProfileId: string | null,
): Promise<GrantResult> {
  if (isLocalAuth()) {
    if (!localProfileId || password !== (process.env.CARZEN_LOCAL_PASSWORD ?? "demo1234")) return { session: null, phoneDisabled: false };
    const token = `local_${randomBytes(24).toString("hex")}`;
    cache().local.set(token, localProfileId);
    // Local sessions live as long as the process: the token is its own refresh token.
    return { session: { token, refreshToken: token, expiresIn: null, identity: { kind: "local", profileId: localProfileId } }, phoneDisabled: false };
  }

  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ ...credentials, password }),
  });
  if (res.status === 400 || res.status === 401 || res.status === 422) {
    let phoneDisabled = false;
    if (res.status === 422 && "phone" in credentials) {
      // Supabase Auth answers 422 `phone_provider_disabled` ("Phone logins are disabled") when the
      // project has the Phone provider switched off — not a wrong password.
      const body = (await res.json().catch(() => null)) as { error_code?: string; msg?: string; message?: string } | null;
      phoneDisabled = body?.error_code === "phone_provider_disabled" || /phone logins are disabled/i.test(body?.msg ?? body?.message ?? "");
    }
    return { session: null, phoneDisabled };
  }
  if (res.status === 429) throw new MockApiError("محاولات كثيرة لتسجيل الدخول، حاول بعد قليل", 429);
  if (!res.ok) throw new Error(`Supabase Auth sign-in failed: ${res.status}`);
  return { session: toSession((await res.json()) as SupabaseTokenBody), phoneDisabled: false };
}

export async function signInWithPassword(
  credentials: { email: string } | { phone: string },
  password: string,
  localProfileId: string | null,
): Promise<Session | null> {
  return (await passwordGrant(credentials, password, localProfileId)).session;
}

/**
 * Wash staff sign in with their phone. When the Supabase project has phone sign-in switched off,
 * the same auth user is signed in through the e-mail on its account instead — same account, same
 * password, so nothing is widened. Only that "provider disabled" answer falls back: a wrong
 * password is never tried a second time.
 */
export async function signInStaffByPhone(
  phone: string,
  password: string,
  staff: { id: string | null; userId: string | null } | null,
): Promise<Session | null> {
  const first = await passwordGrant({ phone }, password, staff?.id ?? null);
  if (first.session || !first.phoneDisabled || !staff?.userId) return first.session;
  const email = await adminUserEmail(staff.userId);
  return email ? signInWithPassword({ email }, password, staff.id ?? null) : null;
}

/**
 * Renews a session from its refresh token (Supabase access tokens last an hour;
 * refresh tokens rotate on every use). Null when the refresh token is invalid,
 * used up or revoked — the client must sign in again.
 */
export async function refreshSession(refreshToken: string): Promise<Session | null> {
  if (!refreshToken) return null;
  if (isLocalAuth()) {
    const profileId = cache().local.get(refreshToken);
    return profileId ? { token: refreshToken, refreshToken, expiresIn: null, identity: { kind: "local", profileId } } : null;
  }
  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (res.status === 400 || res.status === 401 || res.status === 403 || res.status === 422) return null;
  if (res.status === 429) throw new MockApiError("طلبات تجديد كثيرة، حاول بعد قليل", 429);
  if (!res.ok) throw new Error(`Supabase Auth refresh failed: ${res.status}`);
  return toSession((await res.json()) as SupabaseTokenBody);
}

/** The token fields every login/refresh response carries. */
export function sessionTokens(session: Session) {
  return {
    access_token: session.token,
    token_type: "Bearer",
    refresh_token: session.refreshToken,
    expires_in: session.expiresIn,
  };
}

/** Bearer token → identity, or null when the session is invalid or expired. */
export async function identityFromToken(token: string): Promise<Identity | null> {
  if (isLocalAuth()) {
    const profileId = cache().local.get(token);
    return profileId ? { kind: "local", profileId } : null;
  }

  const hit = cache().tokens.get(token);
  if (hit && hit.until > Date.now()) return hit.identity;

  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/user`, { headers: { apikey: key, Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    cache().tokens.delete(token);
    if (res.status === 401 || res.status === 403) return null;
    throw new Error(`Supabase Auth user lookup failed: ${res.status}`);
  }
  const user = (await res.json()) as { id: string };
  const identity: Identity = { kind: "supabase", userId: user.id };
  rememberToken(token, identity);
  return identity;
}

export type NewLogin = { userId: string; password: string } | { skipped: "no_key" | "taken" };

/**
 * Creates the Supabase Auth login of a new account (wash staff by phone, admins
 * by email) with a temporary password, pre-confirmed, using the server-only
 * secret key. Returns the auth user id and the password to hand over, or a
 * reason when it can't: no secret key configured, or the phone/email already
 * has a login (e.g. a customer of the mobile app) — never linked automatically.
 */
export async function createLogin(credentials: { phone: string } | { email: string }): Promise<NewLogin> {
  const secret = process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return { skipped: "no_key" };
  const { url } = supabaseEnv();
  const password = randomBytes(6).toString("base64url");
  const confirm = "phone" in credentials ? { phone_confirm: true } : { email_confirm: true };
  const res = await fetch(`${url}/auth/v1/admin/users`, {
    method: "POST",
    headers: { apikey: secret, Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ...credentials, password, ...confirm }),
  });
  if (res.status === 422 || res.status === 409) return { skipped: "taken" };
  if (!res.ok) throw new Error(`Supabase Auth user creation failed: ${res.status}`);
  const user = (await res.json()) as { id: string };
  return { userId: user.id, password };
}

/** Structured twin of `loginNotice` (GAP-077): clients read the password from here, not from the message. */
export function loginResult(login: NewLogin | null): StaffLoginResult {
  if (!login) return { status: "demo", password: "demo1234" };
  if ("userId" in login) return { status: "created", password: login.password };
  return { status: login.skipped === "taken" ? "taken" : "not_configured", password: null };
}

/** `data.login` plus its flat twins `tempPassword` / `loginStatus` (GAP-077). */
export function loginFields(login: NewLogin | null): { login: StaffLoginResult; tempPassword: string | null; loginStatus: StaffLoginStatus } {
  const result = loginResult(login);
  return { login: result, tempPassword: result.password, loginStatus: result.status === "demo" ? "local" : result.status };
}

/** The account-created message suffix for a `createLogin` result (null: local auth, demo password). */
export function loginNotice(login: NewLogin | null): string {
  if (!login) return "كلمة المرور المؤقتة demo1234";
  if ("userId" in login) return `كلمة المرور المؤقتة: ${login.password} (أرسلها لصاحب الحساب، تظهر مرة واحدة فقط)`;
  return login.skipped === "taken"
    ? "هذا الرقم/البريد له حساب دخول آخر على Wash Up — تواصل مع الدعم لربطه"
    : "لم يُنشأ حساب الدخول (مفتاح Supabase السري غير مضبوط على الخادم)";
}

export async function signOut(token: string): Promise<void> {
  cache().tokens.delete(token);
  if (isLocalAuth()) {
    cache().local.delete(token);
    return;
  }
  const { url, key } = supabaseEnv();
  // scope=local (GAP-065): end THIS session only. GoTrue's default (global) would also sign the
  // user out of the owner app and every other browser.
  await fetch(`${url}/auth/v1/logout?scope=local`, { method: "POST", headers: { apikey: key, Authorization: `Bearer ${token}` } }).catch(
    () => undefined,
  );
}

function adminSecret() {
  return process.env.SUPABASE_SECRET_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
}

export function portalOrigin(): string {
  const env = process.env.NEXT_PUBLIC_SITE_URL ?? process.env.NEXT_PUBLIC_APP_URL;
  if (env) return env.replace(/\/$/, "");
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  return "https://washup-vendor.vercel.app";
}

function assertNewPassword(password: string) {
  if (password.length < 8) throw new MockApiError("كلمة المرور الجديدة 8 أحرف على الأقل", 422, { newPassword: ["8 أحرف على الأقل"] });
}

export async function changePassword(
  accessToken: string,
  staff: { phone: string; userId: string | null },
  currentPassword: string,
  newPassword: string,
) {
  assertNewPassword(newPassword);
  const check = await signInStaffByPhone(staff.phone, currentPassword, { id: null, userId: staff.userId });
  // GAP-044: 422, not 401 — a 401 means "session ended" to the clients and signs the user out.
  if (!check) throw new MockApiError("كلمة المرور الحالية غير صحيحة", 422, { currentPassword: ["غير صحيحة"] });
  // The check above opened a session of its own; close it (GAP-065).
  if (!isLocalAuth()) await signOut(check.token);
  if (isLocalAuth()) return;
  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/user`, {
    method: "PUT",
    headers: { apikey: key, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ password: newPassword }),
  });
  if (!res.ok) throw new MockApiError("تعذر تغيير كلمة المرور", 422);
}

export async function adminUserEmail(userId: string): Promise<string | null> {
  const secret = adminSecret();
  if (!secret) return null;
  const { url } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
    headers: { apikey: secret, Authorization: `Bearer ${secret}` },
  });
  if (!res.ok) return null;
  const user = (await res.json()) as { email?: string | null };
  return user.email?.includes("@") ? user.email : null;
}

export async function adminAttachEmail(userId: string, email: string): Promise<boolean> {
  const secret = adminSecret();
  if (!secret) return false;
  const { url } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/admin/users/${userId}`, {
    method: "PUT",
    headers: { apikey: secret, Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email, email_confirm: true }),
  });
  return res.ok;
}

export async function sendRecoveryEmail(email: string, redirectTo: string) {
  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/recover`, {
    method: "POST",
    headers: { apikey: key, "Content-Type": "application/json" },
    body: JSON.stringify({ email, redirect_to: redirectTo }),
  });
  if (res.status === 429) throw new MockApiError("محاولات كثيرة، حاول بعد قليل", 429);
  if (!res.ok) throw new MockApiError("تعذر إرسال رابط الاسترجاع", 422);
}

export async function setPasswordWithAccessToken(accessToken: string, newPassword: string) {
  assertNewPassword(newPassword);
  if (isLocalAuth()) return;
  const { url, key } = supabaseEnv();
  const res = await fetch(`${url}/auth/v1/user`, {
    method: "PUT",
    headers: { apikey: key, Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ password: newPassword }),
  });
  if (!res.ok) throw new MockApiError("رابط الاسترجاع غير صالح أو منتهٍ", 401);
}
