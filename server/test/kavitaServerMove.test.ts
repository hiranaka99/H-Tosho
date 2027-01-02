import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { sql } from "drizzle-orm";
import { readJson, sendJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";
import {
  fakeKavita,
  scanJob,
  type FakeLibraries,
} from "./helpers/scanKavita.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection, getKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { libraryMutations } = await import("../src/lib/mutations.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { libraryBaseline, recordLibraryBaseline } =
  await import("../src/services/libraryBaselines.js");
const api = asWebApp((await import("../src/routes/api.js")).api);
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const originalFetch = globalThis.fetch;
/** The fake Kavita servers on the network, by address. */
const network = new Map<string, ReturnType<typeof fakeKavita>>();
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const server = network.get(new URL(url).origin);
  if (!server) return new Response("nothing here", { status: 404 });
  return server.fetch(input, init);
};
after(() => {
  globalThis.fetch = originalFetch;
});

const provider = getProvider("anilist")!;
beforeEach(() => {
  network.clear();
  // Leave the previous test's server and its records behind.
  setKavitaConnection({ baseUrl: "", apiKey: "" });
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  // Every series has one candidate with exactly its title.
  provider.search = async (title) => [
    {
      providerId: "anilist",
      providerSeriesId: title,
      title,
      type: "MANGA",
    },
  ];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: id,
    description: "From the provider",
    genres: ["Drama"],
    tags: [],
    writers: [],
    artists: [],
  });
});

let addresses = 0;
/** An address nothing has been saved for. */
const newAddress = () => `https://kavita-${++addresses}.test`;

/** Put a new server on the network; `installId` is what it reports. */
function serverAt(
  baseUrl: string,
  installId?: string,
  libraries: FakeLibraries = {}
) {
  const kavita = fakeKavita(libraries, installId);
  network.set(baseUrl, kavita);
  return kavita;
}

async function call(method: string, route: string, body?: unknown) {
  const response = await api.request(route, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const reply = await readJson(response);
  assert.equal(response.status, 200, JSON.stringify(reply));
  return reply;
}

/** Save the connection as Settings does, with the user's answer when H-Tosho asked. */
const connect = (baseUrl: string, sameServer?: boolean) =>
  call("POST", "/kavita/connection", { baseUrl, apiKey: "key", sameServer });

async function protectedFields(seriesId: number): Promise<string[]> {
  return (await call("GET", `/series/${seriesId}/field-locks`)).lockedFields;
}

async function protect(seriesId: number, ...lockedFields: string[]) {
  const { revision } = await call("GET", `/series/${seriesId}/field-locks`);
  await call("PUT", `/series/${seriesId}/field-locks`, {
    lockedFields,
    expectedRevision: revision,
  });
}

const scan = () => runJob(scanJob(), () => {});

test("a scan after the server moved to a new address leaves a Protected Field unchanged", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  const kavita = serverAt(before, "install-a", { 1: [] });
  await connect(before);
  await scan();
  // Added after the baseline, so the next scan matches it automatically.
  kavita.state.libraries = { 1: [11] };
  await protect(11, "summary");

  network.delete(before);
  network.set(moved, kavita);
  await connect(moved);
  await scan();

  const metadata = kavita.writes
    .filter(({ url }) => url.endsWith("/Series/metadata"))
    .map(({ body }) => JSON.stringify(body));
  assert.equal(metadata.length > 0, true, "the scan matched the new series");
  assert.match(metadata.join(), /Drama/);
  assert.doesNotMatch(metadata.join(), /From the provider/);
});

/** The tables of the open database whose rows belong to one Kavita address. */
const connectionTables = getDb()
  .all<{ name: string }>(
    sql`SELECT m.name FROM sqlite_master m, pragma_table_info(m.name) c
        WHERE m.type = 'table' AND c.name = 'connection_key' ORDER BY m.name`
  )
  .map(({ name }) => name);

/** Insert a row with a made-up value in each column that needs one. */
function insertRow(table: string, connectionKey: string) {
  const columns = getDb().all<{ name: string; type: string }>(
    sql`SELECT name, type FROM pragma_table_info(${table})
        WHERE "notnull" AND dflt_value IS NULL`
  );
  const values = columns.map(({ name, type }) => {
    if (name === "connection_key") return sql`${connectionKey}`;
    return type.toUpperCase() === "TEXT" ? sql`'made up'` : sql`77`;
  });
  getDb().run(
    sql`INSERT INTO ${sql.identifier(table)}
        (${sql.join(
          columns.map(({ name }) => sql.identifier(name)),
          sql`, `
        )}) VALUES (${sql.join(values, sql`, `)})`
  );
}

const rowsAt = (table: string, connectionKey: string) =>
  getDb().get<{ count: number }>(
    sql`SELECT count(*) AS count FROM ${sql.identifier(table)}
        WHERE connection_key = ${connectionKey}`
  ).count;

for (const table of connectionTables)
  test(`${table} rows move with the server`, async () => {
    const [before, moved] = [newAddress(), newAddress()];
    network.set(moved, serverAt(before, "install-a"));
    await connect(before);
    insertRow(table, before);
    await connect(moved);
    assert.deepEqual([rowsAt(table, before), rowsAt(table, moved)], [0, 1]);
  });

/** Records that are kept for the connected server without naming its address. */
function matchSeries(seriesId: number, providerSeriesId: string) {
  const db = getDb();
  db.insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: seriesId,
      status: "matched",
      providerId: "anilist",
      providerSeriesId,
    })
    .run();
  db.insert(schema.syncHistory)
    .values({
      kavitaSeriesId: seriesId,
      seriesTitle: providerSeriesId,
      action: "matched",
    })
    .run();
  db.insert(schema.libraryOverrides)
    .values({ libraryId: seriesId, priorityJson: "[]", autoMatch: false })
    .run();
}
const matches = () =>
  Object.fromEntries(
    getDb()
      .select()
      .from(schema.seriesMatches)
      .all()
      .map((row) => [row.kavitaSeriesId, row.providerSeriesId])
  );
const historyTitles = () =>
  getDb()
    .select()
    .from(schema.syncHistory)
    .orderBy(schema.syncHistory.id)
    .all()
    .map((row) => row.seriesTitle);
const autoMatchIsOff = async (libraryId: number) =>
  !(await call("GET", `/libraries/${libraryId}/override`)).autoMatch;

test("matches, history and library settings are kept when the same server moves", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  network.set(moved, serverAt(before, "install-a"));
  assert.equal((await connect(before)).recordsMoved, false);
  matchSeries(11, "kept");
  await call("PUT", "/libraries/11/override", { titleLanguage: "native" });
  assert.equal((await connect(moved)).recordsMoved, true);
  assert.deepEqual(matches(), { 11: "kept" });
  assert.deepEqual(historyTitles(), ["kept"]);
  assert.equal(await autoMatchIsOff(11), true);
  assert.equal(
    (await call("GET", "/libraries/11/override")).titleLanguage,
    "native"
  );
});

test("library content type follows a moved server and stays separate from other servers", async () => {
  const [before, moved, other] = [newAddress(), newAddress(), newAddress()];
  network.set(moved, serverAt(before, "install-a"));
  serverAt(other, "install-b");
  const route = "/libraries/11/override";
  const contentType = async () => (await call("GET", route)).contentType;
  await connect(before);
  assert.equal(await contentType(), "automatic");
  await call("PUT", route, { contentType: "light-novel" });
  await call("PUT", route, { autoMatch: false, titleLanguage: "native" });
  await connect(moved);
  assert.equal(await contentType(), "light-novel");
  await call("PUT", route, { contentType: "manga" });
  assert.equal((await call("GET", route)).titleLanguage, "native");
  assert.equal(await autoMatchIsOff(11), true);
  await connect(other);
  assert.equal(await contentType(), "automatic");
  await connect(moved);
  assert.equal(await contentType(), "manga");
});

/** Pairs of servers H-Tosho can't compare: what each reports, or that the second is offline. */
const unknownPairs = [
  ["a server that reports no ID", "install-a", undefined],
  ["a server that replaces one without an ID", undefined, "install-b"],
  ["two servers without an ID", undefined, undefined],
  ["a server that can't be reached", "install-a", "offline"],
] as const;

/** Put the pair on the network, connect the first and give it records. */
async function connectFirstOf(
  first: string | undefined,
  second: string | undefined
) {
  const [a, b] = [newAddress(), newAddress()];
  serverAt(a, first);
  if (second !== "offline") serverAt(b, second);
  await connect(a);
  matchSeries(11, "first server");
  await call("PUT", "/libraries/11/override", { titleLanguage: "romaji" });
  await protect(11, "title");
  return [a, b] as const;
}

for (const [name, first, second] of unknownPairs) {
  test(`changing to ${name} saves nothing until the user says whether it is the same server`, async () => {
    const [a, b] = await connectFirstOf(first, second);
    const reply = await connect(b);
    assert.deepEqual([reply.saved, reply.askSameServer], [false, true]);
    assert.equal((await call("GET", "/kavita/status")).baseUrl, a);
    assert.deepEqual(matches(), { 11: "first server" });
    assert.deepEqual(await protectedFields(11), ["title"]);
  });

  test(`records move to ${name} when the user says it is the same server`, async () => {
    const [a, b] = await connectFirstOf(first, second);
    const reply = await connect(b, true);
    assert.deepEqual([reply.saved, reply.recordsMoved], [true, true]);
    assert.equal((await call("GET", "/kavita/status")).baseUrl, b);
    assert.deepEqual(matches(), { 11: "first server" });
    assert.deepEqual(historyTitles(), ["first server"]);
    assert.equal(await autoMatchIsOff(11), true);
    assert.equal(
      (await call("GET", "/libraries/11/override")).titleLanguage,
      "romaji"
    );
    assert.deepEqual(await protectedFields(11), ["title"]);

    // They left the old address, where another server is now.
    serverAt(a, "install-c");
    await connect(a, false);
    assert.deepEqual(matches(), {});
    assert.deepEqual(await protectedFields(11), []);
  });
}

test("the first connection asks nothing, even when the server can't be reached", async () => {
  const offline = await connect(newAddress());
  assert.deepEqual([offline.saved, offline.connected], [true, false]);
});

test("a new key or another spelling of the same address asks nothing", async () => {
  const address = newAddress();
  serverAt(address);
  await connect(address);
  assert.equal((await connect(`${address}/`)).saved, true);
});

test("installation IDs decide when both are known, whatever the user answered", async () => {
  const [a, b, moved] = [newAddress(), newAddress(), newAddress()];
  const kavita = serverAt(a, "install-a");
  serverAt(b, "install-b");
  network.set(moved, kavita);
  await connect(a);
  matchSeries(11, "first server");
  assert.equal((await connect(moved, false)).recordsMoved, true);
  assert.equal((await connect(b, true)).recordsMoved, false);
  assert.deepEqual(matches(), {});
});

test("an answer that is not yes or no is refused", async () => {
  const response = await sendJson(api, "POST", "/kavita/connection", {
    baseUrl: newAddress(),
    apiKey: "key",
    sameServer: "yes",
  });
  assert.equal(response.status, 400);
});

test("a server the user confirmed while it was offline is recognized at its next address", async () => {
  const [before, offline, moved] = [newAddress(), newAddress(), newAddress()];
  network.set(moved, serverAt(before, "install-a"));
  await connect(before);
  await protect(11, "title");
  await connect(offline, true);
  assert.equal((await connect(moved)).recordsMoved, true);
  assert.deepEqual(await protectedFields(11), ["title"]);
});

test("reverting a confirmed move leaves another server's records out", async () => {
  const [a, b] = [newAddress(), newAddress()];
  serverAt(b, "displaced-during-rollback");
  await connect(b);
  matchSeries(11, "other server");
  await protect(11, "title");
  serverAt(a);
  await connect(a, false);
  matchSeries(12, "moving server");
  await protect(12, "summary");

  // It takes over the other server's address, where its key is refused.
  serverAt(b, "install-a").state.admin = false;
  assert.equal((await connect(b, true)).canRestore, true);
  await call("POST", "/kavita/connection/restore");
  assert.deepEqual(matches(), { 12: "moving server" });
  assert.deepEqual(await protectedFields(11), []);
  assert.deepEqual(await protectedFields(12), ["summary"]);
});

for (const [name, first, second] of [
  ["a different server", "install-a", "install-b"],
  ...unknownPairs,
] as const)
  test(`records stay separate for ${name}, and switching back restores them`, async () => {
    const [a, b] = await connectFirstOf(first, second);
    assert.equal((await connect(b, false)).recordsMoved, false);
    assert.deepEqual(matches(), {});
    assert.deepEqual(await protectedFields(11), []);
    assert.equal(
      (await call("GET", "/libraries/11/override")).titleLanguage,
      null
    );
    assert.equal((await connect(a, false)).recordsMoved, false);
    assert.deepEqual(matches(), { 11: "first server" });
    assert.deepEqual(await protectedFields(11), ["title"]);
    assert.equal(
      (await call("GET", "/libraries/11/override")).titleLanguage,
      "romaji"
    );
  });

/** Give the server records at two addresses, as moves before IDs were stored did. */
async function splitServer(atMoved: () => unknown, atBefore: () => unknown) {
  const [before, moved] = [newAddress(), newAddress()];
  const kavita = serverAt(before, undefined, { 1: [] });
  network.set(moved, kavita);
  await connect(moved);
  await atMoved();
  await connect(before, false);
  await atBefore();
  kavita.state.installId = "install-a";
  await connect(before);
  return { before, moved, kavita };
}

test("current records win over those saved at the new address, and Protected Fields are combined", async () => {
  const { before, moved } = await splitServer(
    async () => {
      matchSeries(11, "saved");
      matchSeries(12, "only saved");
      await protect(11, "title", "summary");
      await protect(12, "genres");
    },
    async () => {
      matchSeries(11, "current");
      await protect(11, "summary", "cover");
      await protect(13, "tags");
    }
  );
  const { revision } = await call("GET", "/series/11/field-locks");
  assert.equal((await connect(moved)).recordsMoved, true);

  assert.deepEqual(matches(), { 11: "current", 12: "only saved" });
  assert.deepEqual(historyTitles(), ["saved", "only saved", "current"]);
  assert.equal(await autoMatchIsOff(12), true);
  assert.deepEqual(await protectedFields(11), ["title", "summary", "cover"]);
  assert.deepEqual(await protectedFields(12), ["genres"]);
  assert.deepEqual(await protectedFields(13), ["tags"]);
  // An editor opened before the move must reload rather than undo the merge.
  assert.notEqual(
    (await call("GET", "/series/11/field-locks")).revision,
    revision
  );

  // Everything lives at the new address now: the old one starts afresh.
  serverAt(before, "install-b");
  await connect(before);
  assert.deepEqual(matches(), {});
  assert.deepEqual(await protectedFields(11), []);
});

test("a library's current baseline replaces the one saved at the new address", async () => {
  const { moved } = await splitServer(
    () => {
      recordLibraryBaseline(1, [11, 12]);
      recordLibraryBaseline(2, [21]);
    },
    () => recordLibraryBaseline(1, [11])
  );
  await connect(moved);
  assert.deepEqual([...(libraryBaseline(1) ?? [])], [11]);
  assert.deepEqual([...(libraryBaseline(2) ?? [])], [21]);
});

test("a server that moves to another server's old address never gets that server's records", async () => {
  const [a, b] = [newAddress(), newAddress()];
  const first = serverAt(a, "install-a");
  const second = serverAt(b, "install-b");
  await connect(b);
  matchSeries(11, "second server");
  await protect(11, "title");
  const taskId = saveDiscovery(b);
  await connect(a);
  matchSeries(12, "first server");
  await protect(12, "summary");

  network.set(a, second);
  network.set(b, first);
  assert.equal((await connect(b)).recordsMoved, true);
  assert.deepEqual(matches(), { 12: "first server" });
  assert.deepEqual(await protectedFields(11), []);
  assert.deepEqual(await protectedFields(12), ["summary"]);

  await connect(a);
  assert.deepEqual(matches(), { 11: "second server" });
  assert.deepEqual(await protectedFields(11), ["title"]);
  assert.equal(savedJob(taskId).payload.connectionKey, a);
});

/** A failed download discovery Task, whose command names the server's address. */
function saveDiscovery(connectionKey: string): number {
  return Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: "scan-downloaded",
        status: "failed",
        payloadJson: JSON.stringify({ path: "/library/a", connectionKey }),
      })
      .run().lastInsertRowid
  );
}
function savedJob(id: number) {
  const row = getDb()
    .select()
    .from(schema.jobs)
    .all()
    .find((job) => job.id === id)!;
  return {
    payload: JSON.parse(row.payloadJson) as { connectionKey?: string },
    state: JSON.parse(row.stateJson) as {
      mergeProtection?: { connectionKey?: string };
    },
  };
}

test("Tasks keep working for the server at its new address", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  network.set(moved, serverAt(before, "install-a"));
  await connect(before);
  const discovery = saveDiscovery(before);
  const merge = Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: "merge-series",
        status: "failed",
        payloadJson: "{}",
        stateJson: JSON.stringify({
          mergeProtection: { connectionKey: before, seriesName: "Kept" },
        }),
      })
      .run().lastInsertRowid
  );
  await connect(moved);
  assert.equal(savedJob(discovery).payload.connectionKey, moved);
  assert.deepEqual(savedJob(merge).state.mergeProtection, {
    connectionKey: moved,
    seriesName: "Kept",
  });
});

test("reading connection status alone cannot change which server inherits records", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  network.set(moved, serverAt(before, "install-a"));
  setKavitaConnection({ baseUrl: before, apiKey: "key" });
  await protect(11, "title");
  assert.equal((await call("GET", "/kavita/status")).configured, true);
  const reply = await connect(moved);
  assert.deepEqual([reply.saved, reply.askSameServer], [false, true]);
  assert.equal((await connect(moved, false)).recordsMoved, false);
  assert.deepEqual(await protectedFields(11), []);
});

for (const [name, reach] of [
  ["the connection status is checked", () => call("POST", "/kavita/status")],
  ["a scan runs", scan],
  [
    "match suggestions are looked for",
    () => runJob(scanJob("scan-matchable"), () => {}),
  ],
] as const)
  test(`an existing install learns the server's ID when ${name}`, async () => {
    const [before, moved] = [newAddress(), newAddress()];
    network.set(moved, serverAt(before, "install-a", { 1: [] }));
    // Saved by a version that did not store the ID.
    setKavitaConnection({ baseUrl: before, apiKey: "key" });
    await protect(11, "title");
    await reach();
    assert.equal((await connect(moved)).recordsMoved, true);
    assert.deepEqual(await protectedFields(11), ["title"]);
  });

test("a move is recognized although the new Auth Key is refused, and reverting it moves the records back", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  const kavita = serverAt(before, "install-a");
  network.set(moved, kavita);
  await connect(before);
  matchSeries(11, "kept");
  await protect(11, "title");
  kavita.state.admin = false;
  const saved = await connect(moved);
  assert.deepEqual(
    [saved.connected, saved.recordsMoved, saved.canRestore],
    [false, true, true]
  );
  assert.deepEqual(await protectedFields(11), ["title"]);

  await call("POST", "/kavita/connection/restore");
  assert.deepEqual(matches(), { 11: "kept" });
  assert.deepEqual(await protectedFields(11), ["title"]);
  // The restored connection still knows its ID.
  assert.equal((await connect(moved)).recordsMoved, true);
});

test("a failed save keeps the ID the address reported before", async () => {
  const [before, moved] = [newAddress(), newAddress()];
  const kavita = serverAt(before, "install-a");
  await connect(before);
  await protect(11, "title");
  network.delete(before);
  assert.equal((await connect(before)).connected, false);
  network.set(moved, kavita);
  assert.equal((await connect(moved)).recordsMoved, true);
  assert.deepEqual(await protectedFields(11), ["title"]);
});

test("the server's ID stays out of the status reply", async () => {
  const address = newAddress();
  serverAt(address, "install-a");
  await connect(address);
  assert.doesNotMatch(
    JSON.stringify(await call("GET", "/kavita/status")),
    /install-a/
  );
});

test("reusing an address keeps each installation's records through switches and replacements", async () => {
  const [a, b] = [newAddress(), newAddress()];
  serverAt(b, "original");
  await connect(b);
  matchSeries(11, "original");
  await protect(11, "title");
  const task = saveDiscovery(b);
  serverAt(a, "away");
  await connect(a);
  serverAt(b, "replacement");
  await connect(b);
  assert.deepEqual(matches(), {});
  assert.deepEqual(await protectedFields(11), []);
  matchSeries(11, "replacement");
  await protect(11, "summary");
  serverAt(b, "original");
  await connect(b);
  assert.deepEqual(matches(), { 11: "original" });
  assert.deepEqual(await protectedFields(11), ["title"]);
  assert.equal(savedJob(task).payload.connectionKey, b);
  serverAt(b, "replacement");
  await call("POST", "/kavita/status");
  serverAt(a, "original");
  await connect(a);
  assert.deepEqual(matches(), { 11: "original" });
  assert.deepEqual(await protectedFields(11), ["title"]);
  await connect(b);
  assert.deepEqual(matches(), { 11: "replacement" });
  assert.deepEqual(await protectedFields(11), ["summary"]);
});

test("a saved address that was offline cannot donate its records when a replacement comes online", async () => {
  const [a, b] = [newAddress(), newAddress()];
  serverAt(b, "offline-original");
  await connect(b);
  matchSeries(11, "original");
  await protect(11, "title");
  serverAt(a, "away-while-offline");
  await connect(a);
  network.delete(b);
  assert.equal((await connect(b, false)).connected, false);
  serverAt(b, "online-replacement");
  const result = await connect(b);
  assert.deepEqual(matches(), {});
  assert.deepEqual(await protectedFields(11), []);
  assert.equal(result.installationChanged, true);
  serverAt(b, "offline-original");
  await connect(b);
  assert.deepEqual(matches(), { 11: "original" });
  assert.deepEqual(await protectedFields(11), ["title"]);
});

test("restoring the previous Kavita server waits for running work", async () => {
  setKavitaConnection({
    baseUrl: "http://kavita-current.invalid",
    apiKey: "current-key",
  });
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: "kavita-previous",
      valueJson: JSON.stringify({
        baseUrl: "http://kavita-previous.invalid",
        apiKey: "previous-key",
      }),
    })
    .onConflictDoUpdate({
      target: schema.keyValueStore.key,
      set: {
        valueJson: JSON.stringify({
          baseUrl: "http://kavita-previous.invalid",
          apiKey: "previous-key",
        }),
      },
    })
    .run();
  let release!: () => void;
  const busy = libraryMutations.run(
    ["*"],
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      })
  );
  try {
    const blocked = await api.request("/kavita/connection/restore", {
      method: "POST",
    });
    assert.equal(blocked.status, 409);
    assert.equal(
      getKavitaConnection().baseUrl,
      "http://kavita-current.invalid"
    );
  } finally {
    release();
    await busy;
    await new Promise((resolve) => setImmediate(resolve)); // ownership is released after the operation settles
  }
  const restored = await api.request("/kavita/connection/restore", {
    method: "POST",
  });
  assert.equal(restored.status, 200, "the snapshot survives a blocked attempt");
  assert.equal(getKavitaConnection().baseUrl, "http://kavita-previous.invalid");
});
