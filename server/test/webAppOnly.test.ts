import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { readJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-web-app-only-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb, closeDb } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");

initDb();
/** Another app's page: the browser adds the session, but not the header. */
const otherPage = createApp({ webDist: null });
const webApp = asWebApp(otherPage);
const owner = { username: "owner", password: "correct horse" };
let cookie = "";

after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const send = (method: string, body?: unknown, extra = {}): RequestInit => ({
  method,
  headers: { "content-type": "application/json", cookie, ...extra },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function assertRefused(response: Response, route: string) {
  assert.equal(response.status, 403, route);
  const reply = await readJson(response);
  assert.equal(reply.code, "not-from-web-app", route);
  // Tabs from before this check know no code: they show this text as it is.
  assert.match(reply.error, /H-Tosho was updated.*Reload/, route);
}

before(async () => {
  await assertRefused(
    await otherPage.request("/api/auth/setup", send("POST", owner)),
    "setup"
  );
  const status = await readJson(await otherPage.request("/api/auth/status"));
  assert.equal(status.setupRequired, true, "a refused setup creates nothing");

  const created = await webApp.request("/api/auth/setup", send("POST", owner));
  assert.equal(created.status, 201);
  cookie = created.headers.get("set-cookie")?.split(";", 1)[0] ?? "";
});

test("no route that changes something accepts a request without the web app's header", async () => {
  const changing = otherPage.routes.filter(
    ({ method }) => !["GET", "HEAD", "OPTIONS", "ALL"].includes(method)
  );
  // The list must really hold the app's routes, or this test checks nothing.
  for (const known of ["/api/auth/login", "/api/kavita/connection"])
    assert.ok(
      changing.some((route) => route.path === known),
      known
    );
  for (const { method, path: pattern } of changing) {
    const url = pattern.replace(/:\w+(\{[^}]*\})?\??/g, "1");
    await assertRefused(
      await otherPage.request(url, send(method, {})),
      `${method} ${pattern}`
    );
  }
});

test("a refused request leaves settings and the session as they were", async () => {
  const interval = async () =>
    (
      await readJson(
        await otherPage.request("/api/settings", { headers: { cookie } })
      )
    ).pollIntervalHours;
  const earlier = await interval();
  const change = send("PUT", { hours: earlier + 1 });
  const url = "/api/settings/poll-interval";

  await assertRefused(await otherPage.request(url, change), url);
  assert.equal(await interval(), earlier);
  await assertRefused(
    await otherPage.request("/api/auth/logout", send("POST")),
    "logout"
  );
  assert.equal(await interval(), earlier, "still signed in");

  assert.equal((await webApp.request(url, change)).status, 200);
  assert.equal(await interval(), earlier + 1);
});

test("a proxy's other host name and HTTPS don't matter", async () => {
  const response = await webApp.request(
    "/api/auth/login",
    send("POST", owner, {
      host: "h-tosho:8787",
      origin: "https://manga.example.org",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "manga.example.org",
    })
  );
  assert.equal(response.status, 200);
});

test("another origin gets no permission to send the header", async () => {
  const preflight = await otherPage.request("/api/settings/poll-interval", {
    method: "OPTIONS",
    headers: {
      origin: "http://localhost:3000",
      "access-control-request-method": "PUT",
      "access-control-request-headers": "x-h-tosho-web-app",
    },
  });
  assert.equal(preflight.headers.get("access-control-allow-origin"), null);
  assert.equal(preflight.headers.get("access-control-allow-headers"), null);
});
