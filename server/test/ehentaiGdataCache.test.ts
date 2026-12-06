import assert from "node:assert/strict";
import dns from "node:dns";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { after, test } from "node:test";

// E-Hentai gallery metadata (gdata) is reused briefly per gallery and shared
// between overlapping lookups, and concurrent pinned-address DNS lookups for
// one host share one resolution.
// Each test uses its own gallery IDs: the caches live for the whole process.

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-ehentai-gdata-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb } = await import("../src/db/index.js");
const { getDownloaderSettings, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { saveEhentaiAccount } =
  await import("../src/services/ehentaiAccount.js");
const { resetEhentaiGate } = await import("../src/downloader/ehentaiGate.js");
const { ehentaiProvider } = await import("../src/downloader/ehentai.js");

initDb();

// ---------------- fake family transport ----------------

type FakeResponse = { status: number; body: string; contentType?: string };
type Router = (
  hostname: string,
  pathAndQuery: string,
  body: string | null
) => FakeResponse;

let route: Router = () => ({ status: 404, body: "no route" });
const requests: Array<{ hostname: string; path: string; body: string | null }> =
  [];
const dnsLookups: string[] = [];
/** Resolver answer delay, so concurrent lookups overlap. */
let dnsDelayMs = 0;
/** API host answer delay, so concurrent gdata lookups overlap. */
let apiDelayMs = 0;

const realRequest = https.request;
const realLookup = dns.lookup;

function fakeRequest(
  options: { servername?: string; path?: string; method?: string },
  onResponse: (res: {
    statusCode: number;
    headers: Record<string, string>;
    resume(): void;
    on(event: string, cb: (arg?: unknown) => void): unknown;
  }) => void
): unknown {
  const reqEvents = new EventEmitter();
  const req = {
    end(body?: string): unknown {
      const hostname = options.servername ?? "";
      const requestPath = options.path ?? "/";
      const formBody = options.method === "POST" && body ? body : null;
      requests.push({ hostname, path: requestPath, body: formBody });
      const response = route(hostname, requestPath, formBody);
      const delayMs = hostname === API_HOST ? apiDelayMs : 0;
      setTimeout(() => {
        const resEvents = new EventEmitter();
        onResponse({
          statusCode: response.status,
          headers: {
            "content-type": response.contentType ?? "application/json",
            "content-length": String(Buffer.byteLength(response.body, "utf8")),
          },
          on: (event, cb) => resEvents.on(event, cb),
          resume: () => {
            /* fixture: body delivered in one chunk */
          },
        });
        resEvents.emit("data", Buffer.from(response.body, "utf8"));
        resEvents.emit("end");
      }, delayMs);
      return req;
    },
    destroy(): void {
      /* fixture: nothing in flight */
    },
    on(event: "error" | "timeout", cb: (error?: Error) => void): unknown {
      return reqEvents.on(event, cb);
    },
  };
  return req;
}

(https as unknown as { request: unknown }).request = fakeRequest;
(dns as unknown as { lookup: unknown }).lookup = (
  hostname: string,
  _options: unknown,
  callback: (
    error: null,
    addresses: Array<{ address: string; family: number }>
  ) => void
): void => {
  dnsLookups.push(hostname);
  setTimeout(
    () => callback(null, [{ address: "93.184.216.34", family: 4 }]),
    dnsDelayMs
  );
};

after(() => {
  (https as unknown as { request: unknown }).request = realRequest;
  (dns as unknown as { lookup: unknown }).lookup = realLookup;
  // The data dir is left in place: Windows locks the open SQLite file.
});

// No pacing: the fixtures must not wait out the production 3s gaps.
const resetGate = (): void =>
  resetEhentaiGate({
    html: { minGapMs: 0, maxConcurrent: 4 },
    api: { minGapMs: 0, maxConcurrent: 4 },
    image: { minGapMs: 0, maxConcurrent: 4 },
  });
resetGate();
saveEhentaiAccount({
  site: "exhentai",
  session: {
    ipb_member_id: "12345678",
    ipb_pass_hash: "0a1b2c3d4e5f6071",
    igneous: "deadbeefcafe",
  },
  expectedRevision: 0,
});
setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });

// ---------------- fixtures ----------------

const API_HOST = "api.e-hentai.org";

interface Gallery {
  gid: string;
  token: string;
}

function gdataEntry(g: Gallery, title = `Gallery ${g.gid}`): object {
  return {
    gid: Number(g.gid),
    token: g.token,
    title,
    category: "Doujinshi",
    thumb: `https://ehgt.org/t/${g.gid}_l.webp`,
    filecount: "12",
    posted: "1763278440",
    tags: ["artist:konboi", "language:english"],
  };
}

/** gdata answers every requested gallery, titled by `title`. */
function serveGdata(title?: (g: Gallery) => string): void {
  route = (hostname, _path, body) => {
    if (hostname !== API_HOST) return { status: 404, body: "no route" };
    const { gidlist } = JSON.parse(body ?? "{}") as {
      gidlist: Array<[number, string]>;
    };
    const entries = gidlist.map(([gid, token]) => {
      const g = { gid: String(gid), token };
      return gdataEntry(g, title?.(g));
    });
    return { status: 200, body: JSON.stringify({ gmetadata: entries }) };
  };
}

const apiRequests = (): Array<{ body: string | null }> =>
  requests.filter((r) => r.hostname === API_HOST);
const requestedGalleries = (): Array<[number, string]> =>
  apiRequests().flatMap(
    (r) =>
      (JSON.parse(r.body ?? "{}") as { gidlist: Array<[number, string]> })
        .gidlist
  );
const resetRequests = (): void => {
  requests.length = 0;
};

const lookUp = (g: Gallery) =>
  ehentaiProvider.search(`${g.gid}-${g.token}`, 25);

// ---------------- gdata cache ----------------

test("a repeated lookup of the same gallery is answered without another API call", async () => {
  resetRequests();
  const g = { gid: "5100001", token: "aaaa000001" };
  serveGdata();

  const first = await lookUp(g);
  const second = await lookUp(g);

  assert.equal(apiRequests().length, 1);
  assert.deepEqual(second, first);
  assert.equal(second[0].title, "Gallery 5100001");
  assert.equal(second[0].pageCount, 12);
});

function listPageHtml(galleries: Gallery[]): string {
  const rows = galleries
    .map(
      (g) => `
<tr>
<td class="gl1c glcat"><div class="cn ct2">Doujinshi</div></td>
<td class="gl2c"><div class="glthumb"><img alt="" src="https://ehgt.org/x/${g.gid}.webp"></div><div id="posted_${g.gid}">2026-11-15 12:34</div></td>
<td class="gl3c glname"><a href="https://exhentai.org/g/${g.gid}/${g.token}/"><div class="glink">Listed ${g.gid}</div><div class="gt" title="language:english">english</div></a></td>
<td class="gl4c glhide"><div>3 pages</div></td>
</tr>`
    )
    .join("\n");
  return `<html><body><form action="https://exhentai.org/" method="get"><input name="f_search"></form><div class="searchnav"><span id="unext">Next &gt;</span></div><table class="itg gltc"><tr><th>Published</th><th>Title</th></tr>${rows}</table></body></html>`;
}

test("a search asks gdata only for galleries not looked up recently", async () => {
  const known = { gid: "5200001", token: "bbbb000001" };
  const fresh = { gid: "5200002", token: "bbbb000002" };
  serveGdata();
  await lookUp(known);
  resetRequests();
  const gdata = route;
  route = (hostname, requestPath, body) =>
    hostname === "exhentai.org"
      ? { status: 200, body: listPageHtml([known, fresh]) }
      : gdata(hostname, requestPath, body);

  const results = await ehentaiProvider.search("gdata cache list", 25);

  assert.deepEqual(requestedGalleries(), [[5200002, "bbbb000002"]]);
  assert.deepEqual(
    results.map((r) => [r.galleryId, r.pageCount, r.artists]),
    [
      ["5200001-bbbb000001", 12, ["konboi"]],
      ["5200002-bbbb000002", 12, ["konboi"]],
    ]
  );
});

test("a per-gallery error is asked again on the next lookup", async () => {
  resetRequests();
  const g = { gid: "5300001", token: "cccc000001" };
  route = () => ({
    status: 200,
    body: JSON.stringify({
      gmetadata: [{ gid: Number(g.gid), error: "Key missing" }],
    }),
  });
  await assert.rejects(lookUp(g), /unavailable or was removed/);

  serveGdata();
  const results = await lookUp(g);

  assert.equal(apiRequests().length, 2);
  assert.equal(results[0].galleryId, "5300001-cccc000001");
});

test("an invalid gdata response is asked again on the next lookup", async () => {
  resetRequests();
  const g = { gid: "5400001", token: "dddd000001" };
  route = () => ({ status: 200, body: "<html>not json</html>" });
  await assert.rejects(lookUp(g), /unexpected response/);
  route = () => ({ status: 502, body: "bad gateway" });
  await assert.rejects(lookUp(g));

  serveGdata();
  const results = await lookUp(g);

  assert.equal(apiRequests().length, 3);
  assert.equal(results[0].galleryId, "5400001-dddd000001");
});

test("a cached gallery is looked up again once five minutes have passed", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  // The lane's last start would otherwise lie in the future once the real
  // clock is back, pacing every later request.
  t.after(resetGate);
  resetRequests();
  const g = { gid: "5500001", token: "eeee000001" };
  serveGdata(() => "Before");
  await lookUp(g);

  t.mock.timers.tick(4 * 60_000);
  assert.equal((await lookUp(g))[0].title, "Before");
  assert.equal(apiRequests().length, 1);

  serveGdata(() => "After");
  t.mock.timers.tick(60_000 + 1);
  assert.equal((await lookUp(g))[0].title, "After");
  assert.equal(apiRequests().length, 2);
});

test("the cache keeps about 500 galleries, dropping the least recently used", async () => {
  serveGdata();
  const galleries = Array.from({ length: 501 }, (_, i) => ({
    gid: String(5600000 + i),
    token: `ffff${String(i).padStart(6, "0")}`,
  }));
  for (const g of galleries) await lookUp(g);
  resetRequests();

  await lookUp(galleries[500]);
  await lookUp(galleries[1]);
  assert.equal(apiRequests().length, 0, "recent galleries stay cached");

  await lookUp(galleries[0]);
  assert.deepEqual(requestedGalleries(), [[5600000, "ffff000000"]]);
});

// ---------------- overlapping lookups ----------------

/** Run `body` while every gdata answer takes `ms` to arrive. */
async function withSlowApi<T>(ms: number, body: () => Promise<T>): Promise<T> {
  apiDelayMs = ms;
  try {
    return await body();
  } finally {
    apiDelayMs = 0;
  }
}

test("concurrent lookups of the same gallery share one API call", async () => {
  resetRequests();
  const g = { gid: "5800001", token: "acac000001" };
  serveGdata();

  const [first, second] = await withSlowApi(50, () =>
    Promise.all([lookUp(g), lookUp(g)])
  );

  assert.equal(apiRequests().length, 1);
  assert.equal(first[0].title, "Gallery 5800001");
  assert.deepEqual(second, first);
});

test("a search overlapping a lookup in flight asks gdata only for its other galleries", async () => {
  const inFlight = { gid: "5800011", token: "acac000011" };
  const fresh = { gid: "5800012", token: "acac000012" };
  serveGdata();
  resetRequests();
  const gdata = route;
  route = (hostname, requestPath, body) =>
    hostname === "exhentai.org"
      ? { status: 200, body: listPageHtml([inFlight, fresh]) }
      : gdata(hostname, requestPath, body);

  const [lookup, results] = await withSlowApi(80, () =>
    Promise.all([
      lookUp(inFlight),
      ehentaiProvider.search("gdata overlap list", 25),
    ])
  );

  assert.deepEqual(requestedGalleries(), [
    [5800011, "acac000011"],
    [5800012, "acac000012"],
  ]);
  assert.equal(lookup[0].pageCount, 12);
  assert.deepEqual(
    results.map((r) => [r.galleryId, r.pageCount, r.artists]),
    [
      ["5800011-acac000011", 12, ["konboi"]],
      ["5800012-acac000012", 12, ["konboi"]],
    ]
  );
});

test("a lookup sharing a cancelled one's API call asks again itself", async () => {
  resetRequests();
  const g = { gid: "5800021", token: "acac000021" };
  serveGdata();
  const cancelled = new AbortController();

  const [first, second] = await withSlowApi(50, () => {
    const abandoned = ehentaiProvider.searchChunk!(
      `${g.gid}-${g.token}`,
      null,
      25,
      undefined,
      undefined,
      cancelled.signal
    );
    const kept = lookUp(g);
    setTimeout(() => cancelled.abort(), 10);
    return Promise.allSettled([abandoned, kept]);
  });

  assert.equal(first.status, "rejected");
  assert.equal(second.status, "fulfilled");
  assert.equal(
    second.status === "fulfilled" ? second.value[0].galleryId : null,
    "5800021-acac000021"
  );
});

// ---------------- pinned DNS ----------------

test("concurrent lookups to one host share a single DNS resolution", async (t) => {
  // Well past the pinned-address reuse window of every earlier lookup (the
  // expiry test resolved at a mocked later time), so the host resolves again.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60 * 60_000 });
  t.after(resetGate);
  t.after(() => {
    dnsDelayMs = 0;
  });
  serveGdata();
  resetRequests();
  dnsLookups.length = 0;
  dnsDelayMs = 30;

  const results = await Promise.all([
    lookUp({ gid: "5700001", token: "abab000001" }),
    lookUp({ gid: "5700002", token: "abab000002" }),
    lookUp({ gid: "5700003", token: "abab000003" }),
  ]);

  assert.deepEqual(
    results.map((r) => r[0].galleryId),
    ["5700001-abab000001", "5700002-abab000002", "5700003-abab000003"]
  );
  assert.equal(apiRequests().length, 3);
  assert.deepEqual(dnsLookups, [API_HOST]);
});
