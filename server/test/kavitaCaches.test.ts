import { sendJson } from "./helpers/json.js";
import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, test } from "node:test";

const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { api } = await import("../src/routes/api.js");
const { kavitaCoverUrl } = await import("../src/routes/api/helpers.js");
initDb();

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Answers Kavita's library list, counting the requests per server. */
function kavitaLibraryServers(names: Record<string, string> = {}) {
  const asked = new Map<string, number>();
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/api/Library/libraries");
    asked.set(url.origin, (asked.get(url.origin) ?? 0) + 1);
    return Response.json([
      { id: 1, name: names[url.origin] ?? "Manga", type: 0, folders: ["/m"] },
    ]);
  };
  return { asked: (origin: string) => asked.get(origin) ?? 0 };
}

/** Answers Kavita's server info, counting the requests per server. */
function kavitaInfoServers(installIds: Record<string, string> = {}) {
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

async function kavitaStatus(): Promise<Record<string, unknown>> {
  const response = await api.request("/kavita/status");
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

async function saveKavitaConnection(body: {
  baseUrl: string;
  apiKey: string;
  sameServer?: boolean;
}): Promise<Record<string, unknown>> {
  const response = await sendJson(api, "POST", "/kavita/connection", body);
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

describe("Kavita libraries shared across requests", () => {
  let server = 0;
  /** A Kavita origin no earlier test has cached libraries for. */
  const newServer = () => `https://kavita-${++server}.example`;

  it("are asked of Kavita once by fresh clients of one connection within 30 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaLibraryServers();

    await new KavitaClient(origin, "key").getLibraries();
    t.mock.timers.tick(29_000);
    const [library] = await new KavitaClient(origin, "key").getLibraries();

    assert.equal(library?.name, "Manga");
    assert.equal(kavita.asked(origin), 1);
  });

  it("are asked again once 30 seconds have passed since Kavita answered", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaLibraryServers();

    await new KavitaClient(origin, "key").getLibraries();
    t.mock.timers.tick(30_000);
    await new KavitaClient(origin, "key").getLibraries();

    assert.equal(kavita.asked(origin), 2);
  });

  it("are asked again after Kavita failed to answer", async () => {
    const origin = newServer();
    let asked = 0;
    globalThis.fetch = async () => {
      asked += 1;
      if (asked === 1) return Response.json([{ id: "not a number" }]);
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    };

    await assert.rejects(new KavitaClient(origin, "key").getLibraries());
    const [library] = await new KavitaClient(origin, "key").getLibraries();

    assert.equal(library?.name, "Manga");
    assert.equal(asked, 2);
  });

  it("are asked of Kavita again by a caller that needs a fresh list, which later callers reuse", async () => {
    const origin = newServer();
    const names: Record<string, string> = { [origin]: "Manga" };
    const kavita = kavitaLibraryServers(names);

    await new KavitaClient(origin, "key").getLibraries();
    names[origin] = "Renamed";
    const [fresh] = await new KavitaClient(origin, "key").getLibraries({
      fresh: true,
    });
    const [later] = await new KavitaClient(origin, "key").getLibraries();

    assert.equal(fresh?.name, "Renamed");
    assert.equal(later?.name, "Renamed");
    assert.equal(kavita.asked(origin), 2);
  });

  it("keep the earlier list when a fresh request fails", async () => {
    const origin = newServer();
    let asked = 0;
    globalThis.fetch = async () => {
      asked += 1;
      if (asked === 2) return Response.json([{ id: "not a number" }]);
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    };

    await new KavitaClient(origin, "key").getLibraries();
    await assert.rejects(
      new KavitaClient(origin, "key").getLibraries({ fresh: true })
    );
    const [library] = await new KavitaClient(origin, "key").getLibraries();

    assert.equal(library?.name, "Manga");
    assert.equal(asked, 2);
  });

  it("are answered from the cache while a fresh request is still waiting on Kavita", async () => {
    const origin = newServer();
    let asked = 0;
    let answerFresh!: () => void;
    globalThis.fetch = async () => {
      asked += 1;
      if (asked === 2)
        await new Promise<void>((resolve) => (answerFresh = resolve));
      return Response.json([
        { id: 1, name: asked === 1 ? "Manga" : "Renamed", type: 0 },
      ]);
    };

    await new KavitaClient(origin, "key").getLibraries();
    const fresh = new KavitaClient(origin, "key").getLibraries({ fresh: true });
    const [cached] = await new KavitaClient(origin, "key").getLibraries();
    assert.equal(cached?.name, "Manga");

    answerFresh();
    assert.equal((await fresh)[0]?.name, "Renamed");
    const [later] = await new KavitaClient(origin, "key").getLibraries();
    assert.equal(later?.name, "Renamed");
    assert.equal(asked, 2);
  });

  it("share a request in flight when there is no list to answer from", async () => {
    const origin = newServer();
    const kavita = kavitaLibraryServers();

    const [first, second] = await Promise.all([
      new KavitaClient(origin, "key").getLibraries({ fresh: true }),
      new KavitaClient(origin, "key").getLibraries(),
    ]);

    assert.equal(first[0]?.name, "Manga");
    assert.equal(second[0]?.name, "Manga");
    assert.equal(kavita.asked(origin), 1);
  });

  it("are asked of Kavita again as soon as the Kavita connection setting changes", async () => {
    const origin = newServer();
    const kavita = kavitaLibraryServers();

    await new KavitaClient(origin, "key").getLibraries();
    setKavitaConnection({ baseUrl: origin, apiKey: "key" });
    await new KavitaClient(origin, "key").getLibraries();

    assert.equal(kavita.asked(origin), 2);
  });

  it("are never answered from another connection's list", async () => {
    const first = newServer();
    const second = newServer();
    const kavita = kavitaLibraryServers({
      [first]: "First",
      [second]: "Second",
    });

    await new KavitaClient(first, "key").getLibraries();
    const [other] = await new KavitaClient(second, "key").getLibraries();
    await new KavitaClient(first, "other-key").getLibraries();

    assert.equal(other?.name, "Second");
    assert.equal(kavita.asked(second), 1);
    assert.equal(kavita.asked(first), 2);
  });
});

describe("Kavita server info shared across requests", () => {
  let server = 0;
  /** A Kavita origin no earlier test has cached server info for. */
  const newServer = () => `https://kavita-info-${++server}.example`;

  it("is asked of Kavita once by fresh clients of one connection within 60 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaInfoServers();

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
    const kavita = kavitaInfoServers();

    await new KavitaClient(origin, "key").getServerInfo();
    t.mock.timers.tick(60_000);
    await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(kavita.asked(origin), 2);
  });

  it("is asked of Kavita again as soon as the Kavita connection setting changes", async () => {
    const origin = newServer();
    const kavita = kavitaInfoServers();

    await new KavitaClient(origin, "key").getServerInfo();
    setKavitaConnection({ baseUrl: origin, apiKey: "key" });
    await new KavitaClient(origin, "key").getServerInfo();

    assert.equal(kavita.asked(origin), 2);
  });

  it("is never answered from another connection's info", async () => {
    const first = newServer();
    const second = newServer();
    const kavita = kavitaInfoServers({ [first]: "first", [second]: "second" });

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
    const kavita = kavitaInfoServers();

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

describe("Kavita status cache", () => {
  /** Server-info requests seen by the stubbed Kavita, one per connection test. */
  let tests: string[] = [];
  let failing = false;

  function stubKavita(): void {
    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/Server/server-info-slim")) {
        tests.push(url);
        if (failing) return new Response("unauthorized", { status: 401 });
        return Response.json({ kavitaVersion: "0.9.1.0" });
      }
      if (url.endsWith("/api/Account"))
        return Response.json({ roles: ["Admin"] });
      return new Response("not found", { status: 404 });
    };
  }

  beforeEach(() => {
    tests = [];
    failing = false;
    stubKavita();
  });

  test("status requests within 30 seconds make one Kavita request", async (t) => {
    setKavitaConnection({ baseUrl: "https://a.test", apiKey: "key" });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const first = await kavitaStatus();
    t.mock.timers.tick(29_000);
    const second = await kavitaStatus();
    assert.equal(tests.length, 1);
    assert.equal(first.version, "0.9.1.0");
    assert.deepEqual(second, first);
    t.mock.timers.tick(2_000);
    await kavitaStatus();
    assert.equal(tests.length, 2);
  });

  test("concurrent status requests share one Kavita request", async () => {
    setKavitaConnection({ baseUrl: "https://b.test", apiKey: "key" });
    const results = await Promise.all([
      kavitaStatus(),
      kavitaStatus(),
      kavitaStatus(),
    ]);
    assert.equal(tests.length, 1);
    for (const result of results) assert.equal(result.version, "0.9.1.0");
  });

  test("an error result is reused within 30 seconds too", async (t) => {
    setKavitaConnection({ baseUrl: "https://c.test", apiKey: "key" });
    failing = true;
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const first = await kavitaStatus();
    assert.equal(first.version, null);
    assert.equal(typeof first.error, "string");
    failing = false;
    t.mock.timers.tick(29_000);
    const second = await kavitaStatus();
    assert.equal(tests.length, 1);
    assert.deepEqual(second, first);
  });

  test("saving a connection tests Kavita once and the next status request reuses that test", async () => {
    setKavitaConnection({ baseUrl: "https://d.test", apiKey: "key" });
    assert.equal((await kavitaStatus()).error, null);
    tests = [];
    const saved = await saveKavitaConnection({
      baseUrl: "https://d2.test",
      apiKey: "rotated",
      sameServer: false,
    });
    assert.equal(saved.connected, true);
    assert.equal(saved.version, "0.9.1.0");
    const after = await kavitaStatus();
    assert.equal(tests.length, 1);
    assert.equal(after.baseUrl, "https://d2.test");
    assert.equal(after.version, "0.9.1.0");
    assert.equal(after.error, null);
  });

  test("a failed save test is what the next status request reports, without testing again", async () => {
    setKavitaConnection({ baseUrl: "https://e.test", apiKey: "key" });
    assert.equal((await kavitaStatus()).error, null);
    tests = [];
    failing = true;
    const saved = await saveKavitaConnection({
      baseUrl: "https://e.test",
      apiKey: "rotated",
    });
    assert.equal(saved.connected, false);
    assert.equal(saved.version, null);
    const after = await kavitaStatus();
    assert.equal(tests.length, 1);
    assert.equal(after.version, null);
    assert.equal(typeof after.error, "string");
    assert.equal(saved.error, after.error);
  });

  test("saving unchanged values still runs a fresh test instead of returning a cached result", async (t) => {
    setKavitaConnection({ baseUrl: "https://f.test", apiKey: "key" });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    failing = true;
    assert.equal(typeof (await kavitaStatus()).error, "string");
    failing = false;
    tests = [];
    t.mock.timers.tick(5_000);
    const saved = await saveKavitaConnection({
      baseUrl: "https://f.test",
      apiKey: "key",
    });
    assert.equal(tests.length, 1);
    assert.equal(saved.connected, true);
    assert.equal((await kavitaStatus()).error, null);
    assert.equal(tests.length, 1);
  });

  test("with Kavita not configured, status answers without any Kavita request", async () => {
    setKavitaConnection({ baseUrl: "", apiKey: "" });
    let requests = 0;
    globalThis.fetch = async () => {
      requests += 1;
      return new Response("unexpected", { status: 500 });
    };
    assert.deepEqual(await kavitaStatus(), {
      configured: false,
      baseUrl: "",
      hasApiKey: false,
    });
    assert.deepEqual(await kavitaStatus(), {
      configured: false,
      baseUrl: "",
      hasApiKey: false,
    });
    assert.equal(requests, 0);
  });

  test("a saved connection reports the address it replaced", async () => {
    setKavitaConnection({ baseUrl: "https://g.test", apiKey: "key" });
    const saved = await saveKavitaConnection({
      baseUrl: "https://h.test",
      apiKey: "other",
    });
    assert.equal(saved.previousBaseUrl, "https://g.test");
  });
});

describe("Kavita cover cache keys", () => {
  it("changes after a successful sync and stays stable between syncs", () => {
    const before = kavitaCoverUrl(42, "series42.png", null);
    const after = kavitaCoverUrl(
      42,
      "series42.png",
      "2026-09-20T15:40:00.000Z"
    );

    assert.equal(before, "/api/kavita/series/42/cover?v=series42.png");
    assert.equal(
      after,
      "/api/kavita/series/42/cover?v=2026-09-20T15%3A40%3A00.000Z"
    );
    assert.notEqual(after, before);
    assert.equal(
      kavitaCoverUrl(42, "series42.png", "2026-09-20T15:40:00.000Z"),
      after
    );
  });
});
