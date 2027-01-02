import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { VERSION_HEADER } from "../src/contracts/webApp.js";
import { asWebApp } from "./helpers/webApp.js";

delete process.env.DO_NOT_TRACK;

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
const { resetLoginThrottle } = await import("../src/services/auth.js");

initDb();
const app = asWebApp(createApp());

function cookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  assert.ok(value, "response must set a session cookie");
  return value.split(";", 1)[0];
}

function json(method: string, body?: unknown, session?: string): RequestInit {
  return {
    method,
    headers: {
      "content-type": "application/json",
      ...(session ? { cookie: session } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

test("first-time setup creates an authenticated session and closes setup", async () => {
  let response = await app.request("/api/auth/status");
  assert.deepEqual(await response.json(), {
    setupRequired: true,
    showUsageNotice: true,
    authenticated: false,
    username: null,
    doujinFeatures: null,
  });

  response = await app.request("/api/health");
  assert.equal(response.status, 403, "setup is required");

  response = await app.request(
    "/api/auth/setup",
    json("POST", { username: "admin", password: "correct horse" })
  );
  assert.equal(response.status, 201);
  const session = cookie(response);

  response = await app.request("/api/auth/status", {
    headers: { cookie: session },
  });
  assert.deepEqual(await response.json(), {
    setupRequired: false,
    authenticated: true,
    username: "admin",
    doujinFeatures: "unanswered",
  });

  response = await app.request(
    "/api/auth/setup",
    json("POST", { username: "other", password: "another password" })
  );
  assert.equal(response.status, 409);
});

test("protected routes require login and password changes invalidate old credentials", async () => {
  let response = await app.request("/api/health");
  assert.equal(response.status, 401);

  response = await app.request(
    "/api/auth/login",
    json("POST", { username: "admin", password: "wrong password" })
  );
  assert.equal(response.status, 401);

  response = await app.request(
    "/api/auth/login",
    json("POST", { username: "admin", password: "correct horse" })
  );
  assert.equal(response.status, 200);
  const oldSession = cookie(response);

  response = await app.request("/api/health", {
    headers: { cookie: oldSession },
  });
  assert.equal(response.status, 200);

  response = await app.request(
    "/api/auth/credentials",
    json(
      "PUT",
      {
        currentPassword: "correct horse",
        username: "owner",
        password: "new secure password",
      },
      oldSession
    )
  );
  assert.equal(response.status, 200);
  const newSession = cookie(response);

  response = await app.request("/api/health", {
    headers: { cookie: oldSession },
  });
  assert.equal(response.status, 401);
  response = await app.request(
    "/api/auth/login",
    json("POST", { username: "admin", password: "correct horse" })
  );
  assert.equal(response.status, 401);
  response = await app.request(
    "/api/auth/login",
    json("POST", { username: "owner", password: "new secure password" })
  );
  assert.equal(response.status, 200);

  response = await app.request("/api/auth/logout", {
    method: "POST",
    headers: { cookie: newSession },
  });
  assert.equal(response.status, 200);
  response = await app.request("/api/health", {
    headers: { cookie: newSession },
  });
  assert.equal(response.status, 401);
});

test("only a signed-in browser is told the server's version", async () => {
  const login = await app.request(
    "/api/auth/login",
    json("POST", { username: "owner", password: "new secure password" })
  );
  assert.equal(login.headers.get(VERSION_HEADER), null);

  const { version }: { version: string } = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8")
  );
  const signedIn = await app.request("/api/health", {
    headers: { cookie: cookie(login) },
  });
  assert.equal(signedIn.headers.get(VERSION_HEADER), version);
  const signedOut = await app.request("/api/health");
  assert.equal(signedOut.headers.get(VERSION_HEADER), null);
});

test("malformed JSON returns a client error instead of an internal failure", async () => {
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(
    login.status,
    401,
    "login handles its own malformed body without exposing internals"
  );

  const authenticated = await app.request(
    "/api/auth/login",
    json("POST", { username: "owner", password: "new secure password" })
  );
  const session = cookie(authenticated);
  (await import("../src/services/settings.js")).setDoujinFeatures(true);
  const response = await app.request("/api/doujin/search", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: session },
    body: "{",
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: "source and query are required",
  });
});

test("authenticated API responses do not opt arbitrary origins into credentialed CORS", async () => {
  const authenticated = await app.request(
    "/api/auth/login",
    json("POST", { username: "owner", password: "new secure password" })
  );
  const session = cookie(authenticated);
  const response = await app.request("/api/health", {
    headers: { cookie: session, origin: "https://attacker.example" },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("a login still being checked when the password changes gets no session", async () => {
  const authenticated = await app.request(
    "/api/auth/login",
    json("POST", { username: "owner", password: "new secure password" })
  );
  const session = cookie(authenticated);

  const change = Promise.resolve(
    app.request(
      "/api/auth/credentials",
      json(
        "PUT",
        { currentPassword: "new secure password", password: "third password" },
        session
      )
    )
  );
  // Logins with the old password keep arriving while the change runs, so
  // some of them are still being checked when the new password is stored.
  // Cap the burst so the libuv threadpool isn't flooded with dozens of scrypt jobs.
  const logins: Promise<Response>[] = [];
  const tryLogin = () => {
    if (logins.length >= 6) return;
    resetLoginThrottle();
    logins.push(
      Promise.resolve(
        app.request(
          "/api/auth/login",
          json("POST", { username: "owner", password: "new secure password" })
        )
      )
    );
  };
  tryLogin();
  tryLogin();
  const timer = setInterval(tryLogin, 25);
  try {
    assert.equal((await change).status, 200);
  } finally {
    clearInterval(timer);
    resetLoginThrottle();
  }

  let stillSignedIn = 0;
  for (const response of await Promise.all(logins)) {
    const issued = response.headers.get("set-cookie")?.split(";", 1)[0];
    if (!issued) continue;
    const health = await app.request("/api/health", {
      headers: { cookie: issued },
    });
    if (health.status === 200) stillSignedIn++;
  }
  assert.equal(
    stillSignedIn,
    0,
    "no session from the old password outlives the change"
  );
  assert.equal(
    (
      await app.request(
        "/api/auth/login",
        json("POST", { username: "owner", password: "third password" })
      )
    ).status,
    200
  );
});

test("only one concurrent change can replace the same credentials", async () => {
  const currentPassword = "third password";
  const session = cookie(
    await app.request(
      "/api/auth/login",
      json("POST", { username: "owner", password: currentPassword })
    )
  );
  const passwords = ["first replacement", "second replacement"];
  const responses = await Promise.all(
    passwords.map(async (password) =>
      app.request(
        "/api/auth/credentials",
        json("PUT", { currentPassword, password }, session)
      )
    )
  );
  assert.deepEqual(
    responses.map((r) => r.status).toSorted((a, b) => a - b),
    [200, 409]
  );
  const winner = responses.findIndex((r) => r.ok);
  assert.equal(responses[1 - winner].headers.has("set-cookie"), false);
  assert.equal(
    (
      await app.request("/api/health", {
        headers: { cookie: cookie(responses[winner]) },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await app.request(
        "/api/auth/login",
        json("POST", {
          username: "owner",
          password: passwords[winner],
        })
      )
    ).status,
    200
  );
});

async function resetAndSetupAccount(
  credentials = { username: "owner", password: "owner password" }
): Promise<{
  owner: { username: string; password: string };
  session: string;
}> {
  getDb()
    .delete(schema.keyValueStore)
    .where(eq(schema.keyValueStore.key, "app-auth"))
    .run();
  getDb().delete(schema.authSessions).run();
  resetLoginThrottle();
  const response = await app.request(
    "/api/auth/setup",
    json("POST", credentials)
  );
  assert.equal(response.status, 201);
  return { owner: credentials, session: cookie(response) };
}

describe("concurrent setup and login throttling", () => {
  test("concurrent setup admits exactly one account", async () => {
    getDb()
      .delete(schema.keyValueStore)
      .where(eq(schema.keyValueStore.key, "app-auth"))
      .run();
    getDb().delete(schema.authSessions).run();
    resetLoginThrottle();

    const [first, second] = await Promise.all([
      app.request(
        "/api/auth/setup",
        json("POST", { username: "owner", password: "owner password" })
      ),
      app.request(
        "/api/auth/setup",
        json("POST", { username: "intruder", password: "intruder password" })
      ),
    ]);
    assert.deepEqual(
      [first.status, second.status].toSorted((a, b) => a - b),
      [201, 409]
    );
  });

  test("repeated failed logins are throttled, even for the right password", async () => {
    const { owner } = await resetAndSetupAccount();
    for (let i = 0; i < 6; i++) {
      const response = await app.request(
        "/api/auth/login",
        json("POST", { ...owner, password: "wrong guess" })
      );
      assert.equal(
        response.status,
        401,
        `attempt ${i + 1} is an ordinary failure`
      );
    }
    const locked = await app.request("/api/auth/login", json("POST", owner));
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get("retry-after")) >= 1);
    resetLoginThrottle();
    assert.equal(
      (await app.request("/api/auth/login", json("POST", owner))).status,
      200
    );
  });

  test("failed logins sent in parallel are throttled like sequential ones", async () => {
    const { owner, session } = await resetAndSetupAccount();
    try {
      const statuses = await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const response = await app.request(
            "/api/auth/login",
            json("POST", { ...owner, password: `wrong guess ${i}` })
          );
          return response.status;
        })
      );
      assert.equal(
        statuses.filter((status) => status === 401).length,
        6,
        "only as many guesses are checked as a sequential client gets"
      );
      assert.equal(statuses.filter((status) => status === 429).length, 14);

      // The same holds for the current password of a credentials change.
      resetLoginThrottle();
      const changes = await Promise.all(
        Array.from({ length: 20 }, async (_, i) => {
          const response = await app.request(
            "/api/auth/credentials",
            json(
              "PUT",
              {
                currentPassword: `wrong guess ${i}`,
                password: "replacement 1",
              },
              session
            )
          );
          return response.status;
        })
      );
      assert.equal(changes.filter((status) => status === 401).length, 6);
      assert.equal(changes.filter((status) => status === 429).length, 14);
    } finally {
      resetLoginThrottle();
    }
    assert.equal(
      (await app.request("/api/auth/login", json("POST", owner))).status,
      200,
      "the password was not changed by a wrong guess"
    );
  });
});
