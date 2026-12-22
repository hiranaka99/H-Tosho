/** Sessions outlive the server process, so each server here is a real one. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { webAppHeaders } from "./helpers/webApp.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-auth-restart-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Start H-Tosho on a data folder, as a restart or an update does. */
async function startApp(dataDir: string) {
  const child = fork(
    path.join(import.meta.dirname, "helpers", "appServer.ts"),
    {
      execArgv: ["--import", import.meta.resolve("tsx")],
      env: { ...process.env, HTOSHO_DATA_DIR: dataDir },
    }
  );
  const port: unknown = await Promise.race([
    once(child, "message").then(([message]: unknown[]) => message),
    once(child, "exit").then(([code]: unknown[]) => {
      throw new Error(`The app exited with code ${String(code)}`);
    }),
  ]);
  return {
    request: (
      url: string,
      options: { method?: string; body?: unknown; session?: string } = {}
    ) =>
      fetch(`http://127.0.0.1:${String(port)}${url}`, {
        method: options.method ?? "GET",
        headers: {
          "content-type": "application/json",
          ...webAppHeaders,
          ...(options.session ? { cookie: options.session } : {}),
        },
        ...(options.body === undefined
          ? {}
          : { body: JSON.stringify(options.body) }),
      }),
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.disconnect();
      await exited;
    },
  };
}
type App = Awaited<ReturnType<typeof startApp>>;

const owner = { username: "owner", password: "correct horse" };

function sessionOf(response: Response): string {
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie, "the response must set a session cookie");
  return cookie;
}

const setUp = async (app: App) =>
  sessionOf(
    await app.request("/api/auth/setup", { method: "POST", body: owner })
  );
const signIn = async (app: App, credentials = owner) =>
  sessionOf(
    await app.request("/api/auth/login", { method: "POST", body: credentials })
  );
const statusWith = async (app: App, session: string) =>
  (await app.request("/api/health", { session })).status;

test("a session still works after a restart, except one that was signed out", async () => {
  const dataDir = path.join(root, "restart");
  let app = await startApp(dataDir);
  let kept: string;
  let signedOut: string;
  try {
    kept = await setUp(app);
    signedOut = await signIn(app);
    await app.request("/api/auth/logout", {
      method: "POST",
      session: signedOut,
    });
    assert.equal(await statusWith(app, kept), 200);
  } finally {
    await app.stop();
  }

  app = await startApp(dataDir);
  try {
    assert.equal(await statusWith(app, kept), 200);
    assert.deepEqual(
      await (await app.request("/api/auth/status", { session: kept })).json(),
      { setupRequired: false, authenticated: true, username: "owner" }
    );
    assert.equal(await statusWith(app, signedOut), 401);
  } finally {
    await app.stop();
  }
});

test("changing the credentials ends every session, also after a restart and in another running process", async () => {
  const dataDir = path.join(root, "change");
  const changed = { username: "owner", password: "new secure password" };
  let app = await startApp(dataDir);
  const other = await startApp(dataDir);
  let before: string[];
  let renewed: string;
  try {
    before = [await setUp(app), await signIn(app)];
    for (const session of before)
      assert.equal(await statusWith(other, session), 200);
    renewed = sessionOf(
      await app.request("/api/auth/credentials", {
        method: "PUT",
        session: before[0],
        body: { currentPassword: owner.password, password: changed.password },
      })
    );
    for (const session of before)
      assert.equal(await statusWith(other, session), 401);
    const oldPassword = await other.request("/api/auth/login", {
      method: "POST",
      body: owner,
    });
    assert.equal(oldPassword.status, 401);
    assert.equal(await statusWith(other, await signIn(other, changed)), 200);
  } finally {
    await app.stop();
    await other.stop();
  }

  app = await startApp(dataDir);
  try {
    for (const session of before)
      assert.equal(await statusWith(app, session), 401);
    assert.equal(await statusWith(app, renewed), 200);
  } finally {
    await app.stop();
  }
});

test("the database never holds a session's token", async () => {
  const dataDir = path.join(root, "token");
  const app = await startApp(dataDir);
  let token: string;
  try {
    token = (await setUp(app)).split("=")[1];
  } finally {
    await app.stop();
  }
  const files = fs
    .readdirSync(dataDir)
    .filter((name) => name.startsWith("htosho.db"));
  const stored = Buffer.concat(
    files.map((name) => fs.readFileSync(path.join(dataDir, name)))
  );
  const hash = createHash("sha256").update(token).digest("hex");
  assert.ok(stored.includes(hash), "the hash of the token is stored");
  assert.equal(stored.includes(token), false);
});
