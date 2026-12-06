import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-library-cache-")
);
const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { KavitaClient } = await import("../src/kavita/client.js");
initDb();

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** Answers Kavita's library list, counting the requests per server. */
function kavitaServers(names: Record<string, string> = {}) {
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

let server = 0;
/** A Kavita origin no earlier test has cached libraries for. */
const newServer = () => `https://kavita-${++server}.example`;

describe("Kavita libraries shared across requests", () => {
  it("are asked of Kavita once by fresh clients of one connection within 30 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaServers();

    await new KavitaClient(origin, "key").getLibraries();
    t.mock.timers.tick(29_000);
    const [library] = await new KavitaClient(origin, "key").getLibraries();

    assert.equal(library?.name, "Manga");
    assert.equal(kavita.asked(origin), 1);
  });

  it("are asked again once 30 seconds have passed since Kavita answered", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    const origin = newServer();
    const kavita = kavitaServers();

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
    const kavita = kavitaServers(names);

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
    const kavita = kavitaServers();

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
    const kavita = kavitaServers();

    await new KavitaClient(origin, "key").getLibraries();
    setKavitaConnection({ baseUrl: origin, apiKey: "key" });
    await new KavitaClient(origin, "key").getLibraries();

    assert.equal(kavita.asked(origin), 2);
  });

  it("are never answered from another connection's list", async () => {
    const first = newServer();
    const second = newServer();
    const kavita = kavitaServers({ [first]: "First", [second]: "Second" });

    await new KavitaClient(first, "key").getLibraries();
    const [other] = await new KavitaClient(second, "key").getLibraries();
    await new KavitaClient(first, "other-key").getLibraries();

    assert.equal(other?.name, "Second");
    assert.equal(kavita.asked(second), 1);
    assert.equal(kavita.asked(first), 2);
  });
});
