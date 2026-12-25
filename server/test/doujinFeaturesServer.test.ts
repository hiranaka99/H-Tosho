/** What the real server contacts on its own, with the doujinshi features unanswered, off and on. */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import Database from "better-sqlite3";
import { isRecord } from "../src/contracts/guards.js";
import { fakeKavita } from "./helpers/scanKavita.js";
import { until } from "./helpers/waiting.js";
import { webAppHeaders } from "./helpers/webApp.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-doujin-features-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const DOUJIN_HOST =
  /(^|\.)(hitomi\.la|gold-usergeneratedcontent\.net|nhentai\.net|e-hentai\.org|exhentai\.org)$/;

/** Start the server as an install does, on a data folder and any free port. */
async function startServer(dataDir: string) {
  const outside: string[] = [];
  const child = fork(path.join(import.meta.dirname, "..", "src", "index.ts"), {
    execArgv: [
      "--import",
      import.meta.resolve("../../scripts/ts-resolve-hook.mjs"),
      "--import",
      import.meta.resolve("./helpers/outsideRequests.ts"),
    ],
    env: { ...process.env, HTOSHO_DATA_DIR: dataDir, PORT: "0" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const listening = Promise.withResolvers<number>();
  child.on("message", (message) => {
    if (!isRecord(message)) return;
    if (typeof message.outside === "string") outside.push(message.outside);
    if (typeof message.port === "number") listening.resolve(message.port);
  });
  child.once("exit", (code) =>
    listening.reject(new Error(`The server exited with code ${String(code)}`))
  );
  const port = await listening.promise;
  let session = "";
  const request = async (method: string, url: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: {
        "content-type": "application/json",
        cookie: session,
        ...webAppHeaders,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    session = response.headers.get("set-cookie")?.split(";", 1)[0] ?? session;
    const reply: unknown = await response.json();
    assert.ok(response.ok, `${method} ${url}: ${JSON.stringify(reply)}`);
    return reply;
  };
  return {
    outside,
    request,
    /** Make every connection to `host` fail, instead of hanging. */
    failHost: (host: string) => child.send(host),
    doujinHosts: () => outside.filter((host) => DOUJIN_HOST.test(host)),
    stop: async () => {
      if (child.exitCode !== null) return;
      const exited = once(child, "exit");
      child.kill();
      await exited;
    },
  };
}
const account = { username: "owner", password: "correct horse" };

test("a new install makes no outside request until the doujinshi features are turned on", async () => {
  const server = await startServer(path.join(root, "new"));
  try {
    await server.request("POST", "/auth/setup", account);
    assert.deepEqual(server.outside, []);

    await server.request("PUT", "/settings/doujin-features", { enabled: true });
    await until(
      () => server.doujinHosts().length > 0,
      "a Doujin Provider request"
    );
  } finally {
    await server.stop();
  }
});

test("upgrading keeps the features on for an install with an account, and asks one without", async () => {
  const dataDir = path.join(root, "upgrade");
  /** Put the database back to before the setting existed, version 37. */
  const downgrade = (alsoRun = "") => {
    const sqlite = new Database(path.join(dataDir, "htosho.db"));
    sqlite.exec(`
      DELETE FROM key_value_store WHERE key = 'doujinFeatures';
      DELETE FROM schema_migrations WHERE version >= 38;
      ${alsoRun}
    `);
    sqlite.close();
  };
  let server = await startServer(dataDir);
  await server.request("POST", "/auth/setup", account);
  await server.stop();

  downgrade();
  server = await startServer(dataDir);
  try {
    const reply = await server.request("POST", "/auth/login", account);
    assert.equal(isRecord(reply) && reply.doujinFeatures, "on");
  } finally {
    await server.stop();
  }

  // As in auth/status, an unreadable account also requires setup.
  for (const reset of [
    "DELETE FROM key_value_store WHERE key = 'app-auth';",
    "UPDATE key_value_store SET value_json = '{}' WHERE key = 'app-auth';",
  ]) {
    downgrade(reset);
    server = await startServer(dataDir);
    try {
      const reply = await server.request("POST", "/auth/setup", account);
      assert.equal(isRecord(reply) && reply.doujinFeatures, "unanswered");
      assert.deepEqual(server.outside, []);
    } finally {
      await server.stop();
    }
  }
});

/** A fake Kavita on a port of its own, for a server in another process. */
async function serveKavita() {
  const kavita = fakeKavita({ 1: [11] });
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const reply = await kavita.fetch(`http://kavita${request.url ?? ""}`, {
        method: request.method,
        body: Buffer.concat(chunks).toString() || undefined,
      });
      response.writeHead(reply.status, { "content-type": "application/json" });
      response.end(await reply.text());
    })();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => server.close() };
}

test("switching the doujinshi features holds and starts their background work, and never matching", async () => {
  const dataDir = path.join(root, "switching");
  const kavita = await serveKavita();
  const first = await startServer(dataDir);
  await first.request("POST", "/auth/setup", account);
  await first.request("PUT", "/settings/doujin-features", { enabled: false });
  await first.stop();
  const sqlite = new Database(path.join(dataDir, "htosho.db"));
  const store = sqlite.prepare(
    "INSERT INTO key_value_store (key, value_json) VALUES (?, ?)"
  );
  store.run("kavita", JSON.stringify({ baseUrl: kavita.url, apiKey: "key" }));
  store.run(
    "downloader",
    JSON.stringify({
      downloadDirectory: path.join(dataDir, "out"),
      maxConcurrentDownloads: 2,
    })
  );
  sqlite.exec(`
    INSERT INTO watched_searches (source, query) VALUES ('nhentai', 'artist:someone');
    INSERT INTO download_queue (source, gallery_id, status)
      VALUES ('hitomi', '1', 'queued'), ('hitomi', '2', 'queued'), ('hitomi', '3', 'queued');
  `);
  sqlite.close();

  const server = await startServer(dataDir);
  // While off the API refuses gallery reads. Check the persisted queue and
  // follows in this installation's database without restarting its workers.
  const stored = new Database(path.join(dataDir, "htosho.db"), {
    readonly: true,
  });
  const heldDownloads = () =>
    stored
      .prepare("SELECT status FROM download_queue ORDER BY status")
      .pluck()
      .all();
  const list = async (url: string, key?: string) => {
    const reply = await server.request("GET", url);
    const rows = key && isRecord(reply) ? reply[key] : reply;
    assert.ok(Array.isArray(rows), `${url}: ${JSON.stringify(reply)}`);
    return rows.filter(isRecord);
  };
  const downloads = async () =>
    (await list("/downloads"))
      .map((row) => String(row.status))
      .toSorted((a, b) => a.localeCompare(b));
  const followingChecks = async () =>
    (await list("/jobs"))
      .filter((job) => job.type === "check-watched-searches")
      .map((job) => job.status);
  try {
    await server.request("POST", "/auth/login", account);
    await until(
      () => server.outside.includes("graphql.anilist.co"),
      "matching to contact a Metadata Provider"
    );
    assert.deepEqual(server.doujinHosts(), []);
    assert.deepEqual(heldDownloads(), ["queued", "queued", "queued"]);
    assert.deepEqual(await followingChecks(), []);

    await server.request("PUT", "/settings/doujin-features", { enabled: true });
    await until(
      async () =>
        (await followingChecks())[0] === "running" &&
        (await downloads()).filter((status) => status === "downloading")
          .length === 2,
      "the Following check and the downloads to start"
    );

    await server.request("PUT", "/settings/doujin-features", {
      enabled: false,
    });
    server.failHost("nhentai.net");
    await until(
      async () => (await followingChecks())[0] === "cancelled",
      "the Following check to stop"
    );
    assert.deepEqual(await followingChecks(), ["cancelled"]);
    assert.deepEqual(heldDownloads(), ["downloading", "downloading", "queued"]);
    assert.equal(
      stored.prepare("SELECT count(*) FROM watched_searches").pluck().get(),
      1
    );
  } finally {
    stored.close();
    await server.stop();
    kavita.close();
  }
});
