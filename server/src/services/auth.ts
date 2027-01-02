import type {
  AuthStatus,
  LoggedOutReply,
  SignedInReply,
} from "../contracts/replies.js";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getDb, schema } from "../db/index.js";
import { readStoredValue, writeStoredValue } from "../db/keyValue.js";
import { hasFields, parseJson } from "../contracts/guards.js";
import { VERSION_HEADER } from "../contracts/webApp.js";
import { APP_VERSION } from "../lib/appVersion.js";
import { deleteOldest } from "../lib/collections.js";
import { readJsonObject } from "../lib/requestBody.js";
import { getDoujinFeatures } from "./settings.js";
import { showUsageNotice } from "./usageReport.js";

const AUTH_KEY = "app-auth";
const COOKIE_NAME = "htosho_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const PASSWORD_MIN_LENGTH = 8;

interface StoredCredentials {
  username: string;
  salt: string;
  passwordHash: string;
}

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
function lockoutRemaining(key: string): number {
  const record = failures.get(key);
  if (!record) return 0;
  const now = Date.now();
  if (now - record.firstAt > FAILURE_WINDOW_MS && now >= record.lockedUntil) {
    failures.delete(key);
    return 0;
  }
  return Math.max(0, record.lockedUntil - now);
}

function recordFailure(key: string): void {
  const now = Date.now();
  let record = failures.get(key);
  if (!record) {
    if (failures.size >= MAX_TRACKED_CLIENTS) {
      deleteOldest(failures);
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

/**
 * Read from the database each time, like the sessions: another process on the
 * same data folder may replace the credentials while this one runs.
 */
export function credentials(): StoredCredentials | null {
  const stored = parseJson(readStoredValue(AUTH_KEY));
  return hasFields(stored, {
    username: "string",
    salt: "string",
    passwordHash: "string",
  })
    ? stored
    : null;
}

/** Every stored password has its own random salt, so the salt identifies it. */
const sameCredentials = (
  a: StoredCredentials | null,
  b: StoredCredentials | null
): boolean => a?.salt === b?.salt;

function hashPassword(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, { N: 16_384, r: 8, p: 1 }, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

/** Replace the credentials and end every session; null when `expected` is outdated. */
export async function storeCredentials(
  username: string,
  password: string,
  expected: StoredCredentials | null
): Promise<StoredCredentials | null> {
  const salt = randomBytes(16);
  const passwordHash = (await hashPassword(password, salt)).toString("base64");
  const value: StoredCredentials = {
    username,
    salt: salt.toString("base64"),
    passwordHash,
  };
  // The credentials may have been replaced during either hash. Holding the
  // write lock from the comparison on also covers other processes.
  return getDb().transaction(
    (tx) => {
      if (!sameCredentials(credentials(), expected)) return null;
      writeStoredValue(AUTH_KEY, JSON.stringify(value));
      tx.delete(schema.authSessions).run();
      return value;
    },
    { behavior: "immediate" }
  );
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

/** The token is random, so a fast unsalted hash is enough to protect it. */
const hashToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/**
 * The signed-in account of a request, or null. Search sessions bind to it, so
 * cursors are never transferable.
 */
export function authenticatedUsername(
  c: Context,
  stored?: StoredCredentials | null
): string | null {
  if (stored === null) return null;
  const token = getCookie(c, COOKIE_NAME);
  if (!token) return null;
  const { authSessions } = schema;
  const session = getDb()
    .select({ expiresAt: authSessions.expiresAt })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.tokenHash, hashToken(token)),
        gt(authSessions.expiresAt, Date.now())
      )
    )
    .get();
  // There is one account, and changing it ends every session.
  return session ? ((stored ?? credentials())?.username ?? null) : null;
}

/**
 * Sign this browser in, unless the credentials it was checked against have
 * been replaced since: that change has already ended every session.
 */
function setSession(c: Context, checked: StoredCredentials): boolean {
  const token = randomBytes(32).toString("base64url");
  const { authSessions } = schema;
  const added = getDb().transaction(
    (tx) => {
      if (!sameCredentials(credentials(), checked)) return false;
      tx.insert(authSessions)
        .values({
          tokenHash: hashToken(token),
          expiresAt: Date.now() + SESSION_TTL_MS,
        })
        .run();
      return true;
    },
    { behavior: "immediate" }
  );
  if (!added) return false;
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
  return true;
}

function clearSession(c: Context): void {
  const token = getCookie(c, COOKIE_NAME);
  if (token)
    getDb()
      .delete(schema.authSessions)
      .where(eq(schema.authSessions.tokenHash, hashToken(token)))
      .run();
  deleteCookie(c, COOKIE_NAME, { path: "/" });
}

/** Check submitted credentials; the username comes back trimmed. */
export function parseCredentialsInput(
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
  const stored = credentials();
  if (!stored) return c.json({ error: "Setup required" }, 403);
  if (!authenticatedUsername(c, stored))
    return c.json({ error: "Authentication required" }, 401);
  // Lets an open tab notice that the server was updated.
  if (APP_VERSION) c.header(VERSION_HEADER, APP_VERSION);
  await next();
  return undefined;
};

/** What a signed-in browser learns with its session, so the app can open on it. */
const signedIn = (username: string): SignedInReply => ({
  authenticated: true,
  username,
  doujinFeatures: getDoujinFeatures(),
});

export function authStatus(c: Context) {
  const stored = credentials();
  const username = authenticatedUsername(c, stored);
  return c.json<AuthStatus>({
    setupRequired: stored === null,
    ...(stored === null ? { showUsageNotice: showUsageNotice() } : {}),
    ...(username === null
      ? { authenticated: false, username, doujinFeatures: null }
      : signedIn(username)),
  });
}

export async function setup(c: Context) {
  const body = await readJsonObject(c);
  if (credentials())
    return c.json({ error: "Setup has already been completed" }, 409);
  const input = parseCredentialsInput(body?.username, body?.password);
  if ("error" in input) return c.json({ error: input.error }, 400);
  // Refused when a concurrent setup stored its credentials during the hash.
  const stored = await storeCredentials(input.username, input.password, null);
  if (!stored || !setSession(c, stored))
    return c.json({ error: "Setup has already been completed" }, 409);
  return c.json(signedIn(input.username), 201);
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
    // Refused when the credentials were replaced during the check: the
    // password is then the old one.
    !setSession(c, stored)
  ) {
    return c.json({ error: "Invalid username or password" }, 401);
  }
  failures.delete(key);
  return c.json(signedIn(stored.username));
}

export function logout(c: Context) {
  clearSession(c);
  return c.json<LoggedOutReply>({ authenticated: false });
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
  const replaced = await storeCredentials(nextUsername, input.password, stored);
  if (!replaced || !setSession(c, replaced))
    return c.json({ error: "Credentials changed. Sign in again." }, 409);
  return c.json(signedIn(nextUsername));
}
