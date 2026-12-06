import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-server-info-cache-")
);
const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { KavitaClient } = await import("../src/kavita/client.js");
initDb();

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Answers Kavita's server info, counting the requests per server. */
function kavitaServers(installIds: Record<string, string> = {}) {
  const asked = new Map<string, number>();
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/api/Server/server-info-slim");
    asked.set(url.origin, (asked.get(url.origin) ?? 0) + 1);
    return Response.json({
      kavitaVersion: "0.9.1.0",
      installId: installIds[url.origin] ?? "install-1",
    });
  };
  return { asked: (origin: string) => asked.get(origin) ?? 0 };
}

let server = 0;
/** A Kavita origin no earlier test has cached server info for. */
const newServer = () => `https://kavita-info-${++server}.example`;

describe("Kavita server info shared across requests", () => {
  it("is asked of Kavita once by fresh clients of one connection within 60 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaServers();

    await new KavitaClient(origin, "key").getServerInfo();
    t.mock.timers.tick(59_000);
    const info = await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(info.installId, "install-1");
    assert.equal(info.version, "0.9.1.0");
    assert.equal(kavita.asked(origin), 1);
  });

  it("is asked again once 60 seconds have passed since Kavita answered", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaServers();

    await new KavitaClient(origin, "key").getServerInfo();
    t.mock.timers.tick(60_000);
    await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(kavita.asked(origin), 2);
  });

  it("is asked of Kavita again as soon as the Kavita connection setting changes", async () => {
    const origin = newServer();
    const kavita = kavitaServers();

    await new KavitaClient(origin, "key").getServerInfo();
    setKavitaConnection({ baseUrl: origin, apiKey: "key" });
    await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(kavita.asked(origin), 2);
  });

  it("is never answered from another connection's info", async () => {
    const first = newServer();
    const second = newServer();
    const kavita = kavitaServers({ [first]: "first", [second]: "second" });

    await new KavitaClient(first, "key").getServerInfo();
    const other = await new KavitaClient(second, "key").getServerInfo();
    await new KavitaClient(first, "other-key").getServerInfo();

    assert.equal(other.installId, "second");
    assert.equal(kavita.asked(second), 1);
    assert.equal(kavita.asked(first), 2);
  });

  it("is asked again after Kavita failed to answer", async () => {
    const origin = newServer();
    let asked = 0;
    globalThis.fetch = async () => {
      asked += 1;
      if (asked === 1) return Response.json({ installId: "no version" });
      return Response.json({ kavitaVersion: "0.9.1.0", installId: "install" });
    };

    await assert.rejects(new KavitaClient(origin, "key").getServerInfo());
    const info = await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(info.installId, "install");
    assert.equal(asked, 2);
  });

  it("shares a request in flight between concurrent lookups", async () => {
    const origin = newServer();
    const kavita = kavitaServers();

    const [first, second] = await Promise.all([
      new KavitaClient(origin, "key").getServerInfo(),
      new KavitaClient(origin, "key").getServerInfo(),
    ]);

    assert.equal(first.installId, "install-1");
    assert.equal(second.installId, "install-1");
    assert.equal(kavita.asked(origin), 1);
  });

  it("does not keep an answer that arrives after the Kavita connection setting changed", async () => {
    const origin = newServer();
    let asked = 0;
    let answerLate!: () => void;
    globalThis.fetch = async () => {
      asked += 1;
      if (asked === 1)
        await new Promise<void>((resolve) => (answerLate = resolve));
      return Response.json({
        kavitaVersion: "0.9.1.0",
        installId: asked === 1 ? "old" : "new",
      });
    };

    const late = new KavitaClient(origin, "key").getServerInfo();
    await new Promise((resolve) => setImmediate(resolve));
    setKavitaConnection({ baseUrl: origin, apiKey: "key" });
    answerLate();
    assert.equal((await late).installId, "old");
    const info = await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(info.installId, "new");
    assert.equal(asked, 2);
  });

  it("stops waiting when the caller's signal aborts without failing other callers", async () => {
    const origin = newServer();
    let asked = 0;
    let answer!: () => void;
    globalThis.fetch = async () => {
      asked += 1;
      await new Promise<void>((resolve) => (answer = resolve));
      return Response.json({ kavitaVersion: "0.9.1.0", installId: "install" });
    };
    const controller = new AbortController();

    const aborted = new KavitaClient(origin, "key").getServerInfo(
      controller.signal
    );
    const other = new KavitaClient(origin, "key").getServerInfo();
    controller.abort();
    await assert.rejects(aborted);
    answer();

    assert.equal((await other).installId, "install");
    assert.equal(asked, 1);
  });

  it("is always asked of Kavita by a connection test", async () => {
    const origin = newServer();
    let asked = 0;
    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/Account")
        return Response.json({ id: 1, username: "admin", roles: ["Admin"] });
      asked += 1;
      return Response.json({ kavitaVersion: "0.9.1.0", installId: "install" });
    };

    await new KavitaClient(origin, "key").getServerInfo();
    await new KavitaClient(origin, "key").testConnection();

    assert.equal(asked, 2);
  });
});
