import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getDb, schema } from "../db/index.js";
import { hasFields } from "../contracts/guards.js";
import { readJsonObject } from "../lib/requestBody.js";

const AUTH_KEY = "app-auth";
const COOKIE_NAME = "htosho_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_SESSIONS = 1000;
const PASSWORD_MIN_LENGTH = 8;

interface StoredCredentials {
  username: string;
  salt: string;
  passwordHash: string;
}

interface Session {
  username: string;
  expiresAt: number;
}

const sessions = new Map<string, Session>();

/**
 * Failed password attempts per client socket address. scrypt alone only slows
 * each guess; it never limits how many run in parallel. After
 * FREE_FAILED_ATTEMPTS failures inside the window, each further attempt from
 * that address must wait an exponentially growing delay (capped, so a shared
 * reverse-proxy address can never lock the owner out for long). The socket
 * address is used rather than X-Forwarded-For, which any client can forge.
 */
const FAILURE_WINDOW_MS = 15 * 60_000;
const FREE_FAILED_ATTEMPTS = 5;
const MAX_LOCKOUT_MS = 5 * 60_000;
const MAX_TRACKED_CLIENTS = 10_000;
interface FailureRecord {
  count: number;
  firstAt: number;
  lockedUntil: number;
}
const failures = new Map<string, FailureRecord>();

function clientKey(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown"; // non-socket adapters (tests, app.request)
  }
}

/** Remaining lockout in ms for this client, 0 when it may try a password. */
function lockoutRemaining(key: string, now = Date.now()): number {
  const record = failures.get(key);
  if (!record) return 0;
  if (now - record.firstAt > FAILURE_WINDOW_MS && now >= record.lockedUntil) {
    failures.delete(key);
    return 0;
  }
  return Math.max(0, record.lockedUntil - now);
}

function recordFailure(key: string, now = Date.now()): void {
  let record = failures.get(key);
  if (
    !record ||
    (now - record.firstAt > FAILURE_WINDOW_MS && now >= record.lockedUntil)
  ) {
    if (!record && failures.size >= MAX_TRACKED_CLIENTS) {
      const oldest = failures.keys().next().value;
      if (oldest !== undefined) failures.delete(oldest);
    }
    record = { count: 0, firstAt: now, lockedUntil: 0 };
    failures.set(key, record);
  }
  record.count++;
  const excess = record.count - FREE_FAILED_ATTEMPTS;
  if (excess > 0)
    record.lockedUntil =
      now + Math.min(1000 * 2 ** (excess - 1), MAX_LOCKOUT_MS);
}

function tooManyAttempts(c: Context, remainingMs: number) {
  const seconds = Math.ceil(remainingMs / 1000);
  c.header("Retry-After", String(seconds));
  return c.json(
    {
      error: `Too many failed attempts. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
    },
    429
  );
}

/**
 * Claims one password check for this client or returns a 429 with Retry-After.
 * The attempt counts as failed from here on and a correct password
 * clears the record, so guesses sent in parallel cannot all pass the lockout
 * check before the first of them is counted. Claim only once the request body
 * has arrived: a claim made earlier could be held open and used later.
 */
async function beginPasswordCheck(c: Context) {
  const key = clientKey(c);
  const waiting = lockoutRemaining(key);
  if (waiting > 0) return tooManyAttempts(c, waiting);
  const body = await readJsonObject(c);
  const locked = lockoutRemaining(key);
  if (locked > 0) return tooManyAttempts(c, locked);
  recordFailure(key);
  return { key, body };
}

/** Test hook: forget all failed-attempt state. */
export function resetLoginThrottle(): void {
  failures.clear();
}

/** Setup hashes asynchronously; this closes the check-then-write window. */
let setupInProgress = false;

/**
 * Parsed credentials cache: credentials() runs on every authenticated request
 * via requireAuth. `undefined` = not yet loaded; storeCredentials is the only
 * writer of the 'app-auth' key (grep-verified), so it keeps the cache in sync.
 */
let cachedCredentials: StoredCredentials | null | undefined;

function credentials(): StoredCredentials | null {
  if (cachedCredentials !== undefined) return cachedCredentials;
  const row = getDb()
    .select()
    .from(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, AUTH_KEY))
    .get();
  if (!row) return null;
  try {
    const parsed: unknown = JSON.parse(row.valueJson);
    if (
      hasFields(parsed, {
        username: "string",
        salt: "string",
        passwordHash: "string",
      })
    ) {
      cachedCredentials = {
        username: parsed.username,
        salt: parsed.salt,
        passwordHash: parsed.passwordHash,
      };
    }
    return cachedCredentials ?? null;
  } catch {
    return null;
  }
}

function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 16_384, r: 8, p: 1 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

async function storeCredentials(
  username: string,
  password: string,
  expected: StoredCredentials | null
): Promise<boolean> {
  const salt = randomBytes(16);
  const passwordHash = (await hashPassword(password, salt)).toString("base64");
  // Another request may have replaced the credentials during either hash.
  // Compare and commit in the same synchronous turn.
  if (credentials() !== expected) return false;
  const value: StoredCredentials = {
    username,
    salt: salt.toString("base64"),
    passwordHash,
  };
  getDb()
    .insert(schema.keyValueStore)
    .values({ key: AUTH_KEY, valueJson: JSON.stringify(value) })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: { valueJson: JSON.stringify(value) },
    })
    .run();
  cachedCredentials = value;
  return true;
}

async function validPassword(
  password: string,
  stored: StoredCredentials
): Promise<boolean> {
  const expected = Buffer.from(stored.passwordHash, "base64");
  const actual = await hashPassword(
    password,
    Buffer.from(stored.salt, "base64")
  );
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function authenticatedUsername(c: Context): string | null {
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return session.username;
}

function setSession(c: Context, username: string): void {
  const now = Date.now();
  if (sessions.size >= MAX_SESSIONS) {
    for (const [key, value] of sessions) {
      if (value.expiresAt <= now) sessions.delete(key);
    }
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      sessions.delete(oldest);
    }
  }
  const token = randomBytes(32).toString("base64url");
  sessions.set(token, { username, expiresAt: now + SESSION_TTL_MS });
  const forwardedProto = c.req
    .header("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim();
  setCookie(c, COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: "Strict",
    secure:
      new URL(c.req.url).protocol === "https:" || forwardedProto === "https",
    path: "/",
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

function clearSession(c: Context): void {
  const token = getCookie(c, COOKIE_NAME);
  if (token) sessions.delete(token);
  deleteCookie(c, COOKIE_NAME, { path: "/" });
}

/** Check submitted credentials; the username comes back trimmed. */
function parseCredentialsInput(
  username: unknown,
  password: unknown
): { username: string; password: string } | { error: string } {
  if (typeof username !== "string" || !username.trim())
    return { error: "Username is required" };
  if (username.trim().length > 100)
    return { error: "Username must be 100 characters or fewer" };
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH)
    return {
      error: `Password must be at least ${PASSWORD_MIN_LENGTH} characters`,
    };
  if (password.length > 1024) return { error: "Password is too long" };
  return { username: username.trim(), password };
}

export const requireAuth: MiddlewareHandler = async (c, next) => {
  if (
    c.req.path === "/api/auth/status" ||
    c.req.path === "/api/auth/setup" ||
    c.req.path === "/api/auth/login"
  ) {
    await next();
    return undefined;
  }
  if (!credentials()) return c.json({ error: "Setup required" }, 403);
  if (!authenticatedUsername(c))
    return c.json({ error: "Authentication required" }, 401);
  await next();
  return undefined;
};

/** The authenticated principal for the current request (null when unauthenticated).
 *  Search sessions bind to this so cursors are never transferable. */
export function currentPrincipal(c: Context): string | null {
  return authenticatedUsername(c);
}

export function authStatus(c: Context) {
  const stored = credentials();
  const username = authenticatedUsername(c);
  return c.json({
    setupRequired: stored === null,
    authenticated: username !== null,
    username,
  });
}

export async function setup(c: Context) {
  const body = await readJsonObject(c);
  if (credentials() || setupInProgress)
    return c.json({ error: "Setup has already been completed" }, 409);
  const input = parseCredentialsInput(body?.username, body?.password);
  if ("error" in input) return c.json({ error: input.error }, 400);
  const { username } = input;
  // Claimed synchronously: a concurrent setup cannot pass the check above
  // while this one is hashing, so only one caller ever receives a session.
  setupInProgress = true;
  try {
    if (!(await storeCredentials(username, input.password, null)))
      return c.json({ error: "Setup has already been completed" }, 409);
  } finally {
    setupInProgress = false;
  }
  setSession(c, username);
  return c.json({ authenticated: true, username }, 201);
}

export async function login(c: Context) {
  const stored = credentials();
  if (!stored) return c.json({ error: "Setup required" }, 403);
  const attempt = await beginPasswordCheck(c);
  if (attempt instanceof Response) return attempt;
  const { key, body } = attempt;
  if (
    typeof body?.username !== "string" ||
    typeof body.password !== "string" ||
    body.username.trim() !== stored.username ||
    !(await validPassword(body.password, stored)) ||
    // The credentials were replaced while this password was being checked:
    // it is the old one, and the change has already ended every session.
    credentials() !== stored
  ) {
    return c.json({ error: "Invalid username or password" }, 401);
  }
  failures.delete(key);
  setSession(c, stored.username);
  return c.json({ authenticated: true, username: stored.username });
}

export function logout(c: Context) {
  clearSession(c);
  return c.json({ authenticated: false });
}

export async function changeCredentials(c: Context) {
  const stored = credentials();
  if (!stored) return c.json({ error: "Setup required" }, 403);
  const attempt = await beginPasswordCheck(c);
  if (attempt instanceof Response) return attempt;
  const { key, body } = attempt;
  if (
    typeof body?.currentPassword !== "string" ||
    !(await validPassword(body.currentPassword, stored))
  ) {
    return c.json({ error: "Current password is incorrect" }, 401);
  }
  failures.delete(key);
  const username =
    body.username === undefined ? stored.username : body.username;
  const input = parseCredentialsInput(username, body.password);
  if ("error" in input) return c.json({ error: input.error }, 400);
  const nextUsername = input.username;
  if (!(await storeCredentials(nextUsername, input.password, stored)))
    return c.json({ error: "Credentials changed. Sign in again." }, 409);
  sessions.clear();
  setSession(c, nextUsername);
  return c.json({ authenticated: true, username: nextUsername });
}
