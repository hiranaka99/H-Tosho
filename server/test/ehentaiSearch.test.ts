import assert from "node:assert/strict";
import dns from "node:dns";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { after, mock, test } from "node:test";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-ehentai-search-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb } = await import("../src/db/index.js");
const { getDownloaderSettings, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { saveEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { resetEhentaiGate } = await import("../src/downloader/ehentaiGate.js");
const { SuggestionsSkipped } = await import("../src/downloader/types.js");
const {
  ehentaiProvider,
  parseEhentaiListPage,
  parseEhentaiGalleryPage,
  parseEhentaiViewerImage,
} = await import("../src/downloader/ehentai.js");
const { parseEhentaiGdata, gdataNumber } =
  await import("../src/downloader/ehentaiGdata.js");
const { parseCommonQuery, compileEhentai } =
  await import("../src/services/unifiedQuery.js");

initDb();

const searchChunk = ehentaiProvider.searchChunk;
if (!searchChunk)
  throw new Error("ehentaiProvider must implement the searchChunk seam");

// ---------------- fake family transport ----------------
//
// The client pins IPs via dns.lookup and connects over node:https directly,
// so the fixture routes by (servername, path) through a patched
// https.request. No real network is touched.

type FakeResponse = { status: number; body: string; contentType?: string };
type Router = (
  hostname: string,
  pathAndQuery: string,
  method: string,
  formBody: string | null
) => FakeResponse;

let route: Router = () => ({ status: 404, body: "no route" });
const requests: Array<{
  hostname: string;
  path: string;
  method: string;
  body: string | null;
  headers: Record<string, string>;
}> = [];

const realRequest = https.request;
const realLookup = dns.lookup;

interface FakeSocketEvents {
  on(event: "data", cb: (chunk: Buffer) => void): unknown;
  on(event: "end", cb: () => void): unknown;
  on(event: "error", cb: (error: Error) => void): unknown;
}

function fakeRequest(
  options: {
    servername?: string;
    path?: string;
    method?: string;
    headers?: Record<string, string>;
  },
  onResponse: (
    res: {
      statusCode: number;
      headers: Record<string, string>;
      resume(): void;
    } & FakeSocketEvents
  ) => void
): unknown {
  const reqEvents = new EventEmitter();
  const req = {
    end(body?: string): unknown {
      const hostname = options.servername ?? "";
      const requestPath = options.path ?? "/";
      const method = options.method ?? "GET";
      const formBody = method === "POST" && body ? body : null;
      requests.push({
        hostname,
        path: requestPath,
        method,
        body: formBody,
        headers: options.headers ?? {},
      });
      let response: FakeResponse;
      try {
        response = route(hostname, requestPath, method, formBody);
      } catch (error) {
        process.nextTick(() => reqEvents.emit("error", error));
        return req;
      }
      process.nextTick(() => {
        const resEvents = new EventEmitter();
        onResponse({
          statusCode: response.status,
          headers: {
            "content-type": response.contentType ?? "text/html; charset=utf-8",
            "content-length": String(Buffer.byteLength(response.body, "utf8")),
          },
          on: (event, cb) => resEvents.on(event, cb),
          resume: () => {
            /* fixture: body delivered in one chunk */
          },
        });
        resEvents.emit("data", Buffer.from(response.body, "utf8"));
        resEvents.emit("end");
      });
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
  _hostname: string,
  _options: unknown,
  callback: (
    error: null,
    addresses: Array<{ address: string; family: number }>
  ) => void
): void => {
  callback(null, [{ address: "93.184.216.34", family: 4 }]);
};

after(() => {
  (https as unknown as { request: unknown }).request = realRequest;
  (dns as unknown as { lookup: unknown }).lookup = realLookup;
  // The data dir is left in place: Windows locks the open SQLite file.
});

// Fast pacing: the fixtures must not wait out the production 3s gaps.
resetEhentaiGate({
  html: { minGapMs: 5, maxConcurrent: 4 },
  api: { minGapMs: 5, maxConcurrent: 4 },
  image: { minGapMs: 5, maxConcurrent: 4 },
});

// ---------------- fixtures ----------------

const SESSION = {
  ipb_member_id: "12345678",
  ipb_pass_hash: "0a1b2c3d4e5f6071",
  igneous: "deadbeefcafe",
};
saveEhentaiAccount({ site: "exhentai", session: SESSION, expectedRevision: 0 });

interface FixtureGallery {
  gid: string;
  token: string;
  title: string;
  pages: number;
  language: string;
  languages?: string[];
  date: string;
}

function listPageHtml(
  galleries: FixtureGallery[],
  nextUrl: string | null
): string {
  const rows = galleries
    .map(
      (g) => `
<tr>
<td class="gl1c glcat"><div class="cn ct2">Doujinshi</div></td>
<td class="gl2c"><div class="glthumb"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" data-src="https://ehgt.org/x/${g.gid}.webp"></div><div id="posted_${g.gid}">${g.date}</div></td>
<td class="gl3c glname"><a href="https://exhentai.org/g/${g.gid}/${g.token}/"><div class="glink">${g.title}</div>${(g.languages ?? [g.language]).map((language) => `<div class="gt" title="language:${language}">${language}</div>`).join("")}</a></td>
<td class="gl4c glhide"><div>${g.pages} pages</div></td>
</tr>`
    )
    .join("\n");
  const pagination = nextUrl
    ? `<div class="searchnav"><a href="${nextUrl.replace(/&/g, "&amp;")}" id="unext">Next &gt;</a></div>`
    : '<div class="searchnav"><span id="unext">Next &gt;</span></div>';
  return `<html><body><form action="https://exhentai.org/" method="get"><input name="f_search"></form>${pagination}<table class="itg gltc"><tr><th>Published</th><th>Title</th></tr>${rows}<tr><td colspan="4" class="itd"><div>Advertisement</div></td></tr></table></body></html>`;
}

function gdataJson(
  entries: Array<{
    gid: string;
    token: string;
    language: string;
    languages?: string[];
    pages: number;
    uploadedTs: string;
    artist?: string;
    tags?: string[];
    error?: string;
  }>
): string {
  return JSON.stringify({
    gmetadata: entries.map((e) =>
      e.error
        ? { gid: Number(e.gid), error: e.error }
        : {
            gid: Number(e.gid),
            token: e.token,
            category: "Doujinshi",
            filecount: String(e.pages),
            posted: e.uploadedTs,
            tags: [
              ...(e.artist ? [`artist:${e.artist}`] : []),
              ...(e.tags ?? []),
              ...(e.languages ?? [e.language]).map(
                (language) => `language:${language}`
              ),
            ],
          }
    ),
  });
}

function galleryPageHtml(
  gid: string,
  token: string,
  pageNumbers: string[],
  total = pageNumbers.length,
  nextUrl: string | null = null
): string {
  const rows = pageNumbers
    .map(
      (n) =>
        `<a href="https://exhentai.org/s/${token.slice(0, 8)}${Number(n).toString(16).padStart(2, "0")}/${gid}-${n}"><div title="Page ${n}: image.webp" style="width:200px;height:280px;background:transparent url(https://thumbnails.hath.network/sprite.webp) -200px 0 no-repeat"></div></a>`
    )
    .join("");
  return `
<html><body>
<div id="gd1"><div style="width:250px;height:350px;background:transparent url(https://ehgt.org/w/cover.webp) 0 0 no-repeat"></div></div>
<div id="gd2"><h1 id="gn">Fixture Gallery</h1><h1 id="gj">オリジナル・タイトル</h1></div>
<div id="gdc"><div class="cs ct2">Doujinshi</div></div>
<div id="gdd"><table>
<tr><td class="gdt1">Posted:</td><td class="gdt2">2026-11-15 12:34</td></tr>
<tr><td class="gdt1">Language:</td><td class="gdt2">English &nbsp;</td></tr>
<tr><td class="gdt1">Length:</td><td class="gdt2">${total} pages</td></tr>
</table></div>
<div id="taglist"><table>
<tr><td class="tc">artist:</td><td><div class="gtl"><a id="ta_artist:konboi" href="https://exhentai.org/tag/artist:konboi">konboi | alias</a></div></td></tr>
<tr><td class="tc">group:</td><td><a id="ta_group:group_a" href="https://exhentai.org/tag/group:group+a">group a</a></td></tr>
<tr><td class="tc">parody:</td><td><a id="ta_parody:some_series" href="https://exhentai.org/tag/parody:some+series">some series</a></td></tr>
<tr><td class="tc">female:</td><td><a id="ta_female:big_breasts" href="https://exhentai.org/tag/female:big+breasts">big breasts</a></td></tr>
</table></div>
<table class="ptt" style="margin:auto"><tr><td>&lt;</td><td>${nextUrl ? `<a href="${nextUrl}">&gt;</a>` : "&gt;"}</td></tr></table>
<div class="gt200" id="gdt">${rows}</div>
</body></html>`;
}

function viewerPageHtml(imageUrl: string): string {
  return `<html><body><div id="i2"><img src="https://ehgt.org/g/p.png"></div><div id="i3"><img src="${imageUrl}" style="height:1790px;width:1280px" id="img"></div></body></html>`;
}

const listRequests = (): Array<{ path: string }> =>
  requests.filter(
    (r) => r.hostname === "exhentai.org" && r.path.startsWith("/?f_search=")
  );
const gdataRequests = (): Array<{ body: string | null }> =>
  requests.filter((r) => r.hostname === "api.e-hentai.org");
const resetRequests = (): void => {
  requests.length = 0;
};

// ---------------- gdata JSON parser ----------------

test("parseEhentaiGdata handles many entries, per-item errors, and entities", () => {
  const entries: Array<{
    gid: string;
    token: string;
    language: string;
    pages: number;
    uploadedTs: string;
    artist?: string;
    error?: string;
  }> = [];
  for (let i = 1; i <= 30; i++) {
    const token = String(i).padStart(10, "0");
    entries.push({
      gid: String(i),
      token,
      language: "English",
      pages: i,
      uploadedTs: String(1763278440 + i),
      artist: i === 3 ? 'Kon & "Boi"' : undefined,
    });
  }
  entries[5] = {
    gid: "6",
    token: "eeeeeeeeee",
    language: "",
    pages: 0,
    uploadedTs: "0",
    error: "1005: Gallery is unavailable or restricted",
  };
  const parsed = parseEhentaiGdata(gdataJson(entries));
  assert.ok(parsed, "document must parse");
  assert.equal(parsed!.length, 30);
  assert.equal(parsed![5].error, "1005: Gallery is unavailable or restricted");
  assert.equal(parsed![2].tags[0].value, 'Kon & "Boi"');
  assert.equal(gdataNumber(parsed![1], "filecount"), 2);
  assert.equal(gdataNumber(parsed![1], "missing"), null);
  assert.equal(parseEhentaiGdata("<html>not JSON</html>"), null);
  assert.equal(
    parseEhentaiGdata('{"gmetadata":['),
    null,
    "unterminated document is not an empty result"
  );
  assert.equal(parseEhentaiGdata('{"error":"bad request"}'), null);
  assert.equal(parseEhentaiGdata('{"gmetadata":[{}]}'), null);
});

// ---------------- native search ----------------

test("E-Hentai autocomplete uses native tag completion with scoped session cookies and exact fragments", async () => {
  resetRequests();
  route = () => ({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({
      tags: {
        "272042": { ns: "artist", tn: "mana" },
        "11604": { ns: "artist", tn: "manabe jouji" },
        "1": { ns: "female", tn: "ignored" },
      },
    }),
  });
  const suggestions = await ehentaiProvider.suggest!('artists:"mana', 2);
  assert.deepEqual(
    suggestions
      .map((s) => s.filter ?? "")
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ['artist:"mana$"', 'artist:"manabe jouji$"'].toSorted((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    )
  );
  assert.equal(requests[0].hostname, "exhentai.org");
  assert.equal(requests[0].path, "/api.php");
  assert.deepEqual(JSON.parse(requests[0].body!), {
    method: "tagsuggest",
    text: "artist:mana",
  });
  assert.ok(
    requests[0].headers.Cookie.includes(
      `ipb_member_id=${SESSION.ipb_member_id}`
    )
  );
  assert.equal(requests[0].headers.Host, "exhentai.org");
  resetRequests();
  assert.deepEqual(await ehentaiProvider.suggest!("pages:20"), []);
  assert.equal(requests.length, 0);
});

test("current compact markup preserves real gallery identities, entities, lazy covers, and Next links", () => {
  const next =
    "https://exhentai.org/?f_search=mana%20language%3Aenglish%24&next=4335420";
  const html = listPageHtml(
    [
      {
        gid: "4335420",
        token: "0c4a972ea6",
        title: "Title &amp; &#x65E5;&#26412; &quot;quoted&quot;",
        pages: 8,
        language: "english",
        date: "2026-11-17 06:24",
      },
    ],
    next
  ).replace('class="itg gltc"', "data-layout='compact' class='gltc itg'");
  const parsed = parseEhentaiListPage(html, "https://exhentai.org/");
  assert.deepEqual(parsed, {
    galleries: [
      {
        gid: "4335420",
        token: "0c4a972ea6",
        title: 'Title & 日本 "quoted"',
        coverUrl: "https://ehgt.org/x/4335420.webp",
        language: "english",
        pageCount: 8,
        uploadedAt: "2026-11-17T06:24:00.000Z",
      },
    ],
    nextUrl: next,
  });
});

test("list titles decode each entity once and keep invalid references as written", () => {
  const html = listPageHtml(
    [
      {
        gid: "4335420",
        token: "0c4a972ea6",
        title: "Tom &#38;lt;3 Jerry &#99999999; &apos;s",
        pages: 8,
        language: "english",
        date: "2026-11-17 06:24",
      },
    ],
    null
  );
  const [gallery] = parseEhentaiListPage(
    html,
    "https://e-hentai.org/"
  ).galleries;
  assert.equal(gallery.title, "Tom &lt;3 Jerry &#99999999; 's");
});

test("a search form alone or malformed gallery row cannot masquerade as empty results", () => {
  for (const html of [
    '<html><form><input name="f_search"></form><p>Unexpected upstream response</p></html>',
    '<table class="itg gltc"><tr><td><a href="https://exhentai.org/g/4335420/0c4a972ea6/">Missing title marker</a></td></tr></table>',
    "<html>Access denied</html>",
  ]) {
    assert.throws(
      () => parseEhentaiListPage(html, "https://exhentai.org/"),
      /gallery table|unrecognized result/
    );
  }
  assert.deepEqual(
    parseEhentaiListPage(
      '<form><input name="f_search"></form><p>No unfiltered results found.</p>',
      "https://exhentai.org/"
    ).galleries,
    []
  );
});

test("search hydrates list results through one gdata batch and applies bans", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["artist:konboi"],
  });

  const galleries: FixtureGallery[] = [
    {
      gid: "1111111",
      token: "aaaaaaaaaa",
      title: "Banned Artist Gallery",
      pages: 12,
      language: "English",
      date: "2026-11-15 12:34",
    },
    {
      gid: "2222222",
      token: "bbbbbbbbbb",
      title: "Kept Gallery",
      pages: 8,
      language: "Japanese",
      date: "2026-11-14 09:00",
    },
  ];
  const nextUrl =
    "https://exhentai.org/?f_search=foo%20-artist%3A%22konboi%24%22%20language%3Aenglish%24&next=1111111";
  route = (hostname, _requestPath) => {
    if (hostname === "api.e-hentai.org") {
      return {
        status: 200,
        body: gdataJson([
          {
            gid: "1111111",
            token: "aaaaaaaaaa",
            language: "English",
            pages: 12,
            uploadedTs: "1763278440",
            artist: "konboi",
          },
          {
            gid: "2222222",
            token: "bbbbbbbbbb",
            language: "English",
            pages: 8,
            uploadedTs: "1763100000",
            artist: "Other Artist",
          },
        ]),
        contentType: "application/json",
      };
    }
    return { status: 200, body: listPageHtml(galleries, nextUrl) };
  };

  const results = await ehentaiProvider.search("foo", 25);
  // The ban must be compiled into the site's own query syntax.
  const searchPath = listRequests()[0]?.path;
  assert.ok(searchPath, "a search request must be made");
  const searchParams = new URL(`https://exhentai.org${searchPath}`)
    .searchParams;
  assert.equal(
    searchParams.get("f_search"),
    'foo -artist:"konboi$" language:english$'
  );
  assert.equal(searchParams.get("f_lang"), null);
  assert.equal(
    searchParams.get("f_cats"),
    "1009",
    "only Doujinshi, Manga, and Artist CG are requested"
  );
  assert.equal(searchParams.get("inline_set"), "dm_l");
  // One gdata batch for the chunk.
  assert.equal(gdataRequests().length, 1);
  assert.deepEqual(JSON.parse(gdataRequests()[0].body!), {
    method: "gdata",
    gidlist: [
      [1111111, "aaaaaaaaaa"],
      [2222222, "bbbbbbbbbb"],
    ],
    namespace: 1,
  });
  const apiRequest = requests.find((r) => r.hostname === "api.e-hentai.org")!;
  assert.equal(apiRequest.headers["Content-Type"], "application/json");
  assert.equal(
    apiRequest.headers.Host,
    "api.e-hentai.org",
    "the pinned IP must retain the API virtual host"
  );
  assert.equal(
    apiRequest.headers.Cookie,
    undefined,
    "account cookies never reach the API"
  );
  // The banned artist's gallery is excluded; the kept one is hydrated.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["2222222-bbbbbbbbbb"]
  );
  assert.equal(
    results[0].language,
    "English",
    "gdata language outranks the list cell"
  );
  assert.equal(results[0].pageCount, 8);
  assert.deepEqual(results[0].artists, ["Other Artist"]);
  assert.equal(results[0].site, "exhentai");
  assert.equal(
    results[0].uploadedAt,
    new Date(1763100000 * 1000).toISOString()
  );
});

test("a namespaced ban is sent in E-Hentai's exact tag syntax", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["female:big breasts"],
  });
  route = () => ({ status: 200, body: listPageHtml([], null) });

  await ehentaiProvider.search("foo", 25);

  const searchPath = listRequests()[0]?.path;
  assert.ok(searchPath, "a search request must be made");
  assert.equal(
    new URL(`https://exhentai.org${searchPath}`).searchParams.get("f_search"),
    'foo -female:"big breasts$" language:english$'
  );
});

/** Serve one list page of the given galleries, each hydrated with its tags. */
function routeTaggedGalleries(
  galleries: Array<{ gid: string; token: string; tags: string[] }>
): void {
  route = (hostname) =>
    hostname === "api.e-hentai.org"
      ? {
          status: 200,
          body: gdataJson(
            galleries.map((g) => ({
              gid: g.gid,
              token: g.token,
              language: "English",
              pages: 10,
              uploadedTs: "1763100000",
              tags: g.tags,
            }))
          ),
          contentType: "application/json",
        }
      : {
          status: 200,
          body: listPageHtml(
            galleries.map((g) => ({
              gid: g.gid,
              token: g.token,
              title: `Gallery ${g.gid}`,
              pages: 10,
              language: "English",
              date: "2026-11-15 12:34",
            })),
            null
          ),
        };
}

test("a namespaced ban drops only galleries with the tag in that namespace", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["female:futanari"],
  });
  routeTaggedGalleries([
    { gid: "3100001", token: "aaaaaaaaaa", tags: ["male:futanari"] },
    { gid: "3100002", token: "bbbbbbbbbb", tags: ["female:futanari"] },
    { gid: "3100003", token: "cccccccccc", tags: ["female:glasses"] },
  ]);

  const results = await ehentaiProvider.search("foo", 25);

  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["3100001-aaaaaaaaaa", "3100003-cccccccccc"]
  );
});

test("a ban with a short namespace alias drops only galleries with the tag in that namespace", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["f:futanari"],
  });
  routeTaggedGalleries([
    { gid: "3150001", token: "aaaaaaaaaa", tags: ["male:futanari"] },
    { gid: "3150002", token: "bbbbbbbbbb", tags: ["female:futanari"] },
  ]);

  const results = await ehentaiProvider.search("foo", 25);

  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["3150001-aaaaaaaaaa"]
  );
});

test("bare bans keep their query text and drop the tag in any namespace", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["futanari", "full color"],
  });
  routeTaggedGalleries([
    { gid: "3200001", token: "aaaaaaaaaa", tags: ["male:futanari"] },
    { gid: "3200002", token: "bbbbbbbbbb", tags: ["female:futanari"] },
    { gid: "3200003", token: "cccccccccc", tags: ["other:full color"] },
    { gid: "3200004", token: "dddddddddd", tags: ["female:glasses"] },
  ]);

  const results = await ehentaiProvider.search("foo", 25);

  const searchPath = listRequests()[0]?.path;
  assert.ok(searchPath, "a search request must be made");
  assert.equal(
    new URL(`https://exhentai.org${searchPath}`).searchParams.get("f_search"),
    'foo -futanari -"full color" language:english$'
  );
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["3200004-dddddddddd"]
  );
});

test("search returns an empty list (not a parse error) on a zero-result page", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  route = () => ({
    status: 200,
    body: '<html><body><form action="https://exhentai.org/" method="get"><input name="f_search"></form><p>No hits found</p></body></html>',
  });

  const results = await ehentaiProvider.search(
    "nothing matches this at all",
    25
  );
  assert.deepEqual(results, []);

  const chunk = await searchChunk("nothing matches this at all", null, 25);
  assert.deepEqual(chunk.items, []);
  assert.equal(chunk.exhausted, true);
  assert.equal(chunk.nextCursor, null);
});

test("searchChunk walks two continuation pages with bounded limits and no fabricated total", async () => {
  resetRequests();
  const page1: FixtureGallery[] = Array.from({ length: 30 }, (_, i) => ({
    gid: String(3000001 + i),
    token: (i + 1).toString(16).padStart(10, "0"),
    title: `Gallery ${i + 1}`,
    pages: i + 1,
    language: "English",
    date: "2026-11-01 00:00",
  }));
  const page2: FixtureGallery[] = Array.from({ length: 3 }, (_, i) => ({
    gid: String(3000031 + i),
    token: `ffffff00${(i + 1).toString(16).padStart(2, "0")}`,
    title: `Gallery ${31 + i}`,
    pages: i + 1,
    language: "English",
    date: "2026-10-01 00:00",
  }));
  const nextUrl =
    "https://exhentai.org/?f_search=bar%20language%3Aenglish%24&next=3000030";
  const gdataFor = (items: FixtureGallery[]): string =>
    gdataJson(
      items.map((g) => ({
        gid: g.gid,
        token: g.token,
        language: "English",
        pages: g.pages,
        uploadedTs: "1763278440",
      }))
    );
  const allFixtures = [...page1, ...page2];
  route = (hostname, requestPath, _method, formBody) => {
    if (hostname === "api.e-hentai.org") {
      const tokens = (
        JSON.parse(formBody!) as { gidlist: Array<[number, string]> }
      ).gidlist.map((g) => g[1]);
      return {
        status: 200,
        body: gdataFor(allFixtures.filter((g) => tokens.includes(g.token))),
        contentType: "application/json",
      };
    }
    if (requestPath.includes("next=3000030"))
      return { status: 200, body: listPageHtml(page2, null) };
    return { status: 200, body: listPageHtml(page1, nextUrl) };
  };

  const chunk1 = await searchChunk("bar", null, 25);
  assert.equal(chunk1.items.length, 25);
  assert.equal(chunk1.exhausted, false);
  assert.ok(chunk1.nextCursor, "chunk 1 must carry a continuation");
  assert.equal(chunk1.total, undefined, "the provider must not invent totals");
  assert.equal(listRequests().length, 1);

  // Chunk 2 is served from the in-page remainder: no new list fetch.
  const chunk2 = await searchChunk("bar", chunk1.nextCursor!, 25);
  assert.equal(chunk2.items.length, 5);
  assert.equal(chunk2.exhausted, false, "page 2 has not been loaded yet");
  assert.ok(chunk2.nextCursor);
  assert.equal(
    listRequests().length,
    1,
    "the in-page buffer must be served without a new list request"
  );

  // Chunk 3 fetches the second list page and exhausts.
  const chunk3 = await searchChunk("bar", chunk2.nextCursor!, 25);
  assert.equal(chunk3.items.length, 3);
  assert.equal(chunk3.exhausted, true);
  assert.equal(chunk3.nextCursor, null);
  assert.equal(
    listRequests().length,
    2,
    "exactly two list pages across the sequence"
  );
  assert.ok(
    listRequests().every(
      (r) =>
        new URL(`https://exhentai.org${r.path}`).searchParams.get(
          "inline_set"
        ) === "dm_l"
    ),
    "continued requests keep the compact layout"
  );
  assert.ok(
    listRequests().every(
      (r) =>
        new URL(`https://exhentai.org${r.path}`).searchParams.get("f_cats") ===
        "1009"
    ),
    "category restriction survives continuation links that omit the mask"
  );

  const all = [...chunk1.items, ...chunk2.items, ...chunk3.items];
  assert.ok(
    all.every((gallery) => gallery.language === "English"),
    "all continued chunks retain the English default"
  );
  assert.equal(
    new Set(all.map((r) => r.galleryId)).size,
    33,
    "no duplicates, no dropped galleries"
  );
});

test("a per-item gdata error keeps the list-page result instead of dropping it", async () => {
  resetRequests();
  const galleries: FixtureGallery[] = [
    {
      gid: "4444444",
      token: "cccccccccc",
      title: "Broken Metadata",
      pages: 5,
      language: "English",
      date: "2026-11-15 12:34",
    },
  ];
  route = (hostname) => {
    if (hostname === "api.e-hentai.org") {
      return {
        status: 200,
        body: gdataJson([
          {
            gid: "4444444",
            token: "cccccccccc",
            language: "",
            pages: 0,
            uploadedTs: "0",
            error: "1005: Gallery is unavailable or restricted",
          },
        ]),
        contentType: "application/json",
      };
    }
    return { status: 200, body: listPageHtml(galleries, null) };
  };
  const results = await ehentaiProvider.search("foo", 25);
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["4444444-cccccccccc"]
  );
  assert.equal(
    results[0].language,
    "English",
    "falls back to the list cell when gdata failed for the item"
  );
  assert.equal(results[0].pageCount, 5);
  assert.equal(results[0].uploadedAt, "2026-11-15T12:34:00.000Z");
  assert.equal(
    results[0].coverUrl,
    "https://ehgt.org/x/4444444.webp",
    "lazy cover wins over the placeholder"
  );
});

test("an explicit supported language overrides the English default", async () => {
  resetRequests();
  route = () => ({ status: 200, body: listPageHtml([], null) });
  await ehentaiProvider.search("foo", 25, undefined, { language: "Japanese" });
  const searchPath = listRequests()[0]?.path;
  assert.ok(searchPath);
  const params = new URL(`https://exhentai.org${searchPath}`).searchParams;
  assert.equal(params.get("f_search"), "foo language:japanese$");
});

test("English defaults prefer English on multilingual results and exclude known non-English matches", async () => {
  resetRequests();
  const galleries: FixtureGallery[] = [
    {
      gid: "4100001",
      token: "1111111111",
      title: "Japanese only",
      pages: 4,
      language: "Japanese",
      date: "2026-11-01 00:00",
    },
    {
      gid: "4100002",
      token: "2222222222",
      title: "Multilingual",
      pages: 5,
      language: "Japanese",
      languages: ["Japanese", "English"],
      date: "2026-11-01 00:00",
    },
    {
      gid: "4100003",
      token: "3333333333",
      title: "English only",
      pages: 6,
      language: "English",
      date: "2026-11-01 00:00",
    },
  ];
  let metadataAvailable = true;
  route = (hostname) =>
    hostname === "api.e-hentai.org"
      ? metadataAvailable
        ? {
            status: 200,
            contentType: "application/json",
            body: gdataJson(
              galleries.map((g) => ({ ...g, uploadedTs: "1763278440" }))
            ),
          }
        : { status: 503, body: "Unavailable" }
      : { status: 200, body: listPageHtml(galleries, null) };
  const expectedEnglish = ["4100002-2222222222", "4100003-3333333333"];
  const results = await ehentaiProvider.search("foo", 25);
  assert.deepEqual(
    results.map((g) => g.galleryId),
    expectedEnglish
  );
  assert.ok(results.every((g) => g.language === "English"));
  assert.deepEqual(
    (await searchChunk("foo", null, 25)).items.map((g) => g.galleryId),
    expectedEnglish
  );

  for (const [query, opts] of [
    ["foo", { language: "Japanese" }],
    ["language:japanese foo", undefined],
  ] as const) {
    const japanese = await ehentaiProvider.search(query, 25, undefined, opts);
    assert.deepEqual(
      japanese.map((g) => g.galleryId),
      ["4100001-1111111111", "4100002-2222222222"]
    );
    assert.ok(japanese.every((g) => g.language === "Japanese"));
  }
  assert.equal(
    (await ehentaiProvider.search("foo", 25, undefined, { language: "all" }))
      .length,
    3
  );

  metadataAvailable = false;
  const fallback = await ehentaiProvider.search("foo", 25);
  assert.deepEqual(
    fallback.map((g) => g.galleryId),
    expectedEnglish
  );
  assert.ok(
    fallback.every((g) => g.language === "English"),
    "list tags retain the English preference when metadata is unavailable"
  );
});

test("native language filters and all-language searches do not acquire an English restriction", async () => {
  resetRequests();
  route = () => ({ status: 200, body: listPageHtml([], null) });
  await ehentaiProvider.search("language:japanese mana", 25);
  await ehentaiProvider.search("mana", 25, undefined, { language: "all" });
  const queries = listRequests().map((r) =>
    new URL(`https://exhentai.org${r.path}`).searchParams.get("f_search")
  );
  assert.deepEqual(queries, ["language:japanese mana", "mana"]);
});

test("artist queries quote names without changing existing phrases, exclusions, or language filters", async () => {
  resetRequests();
  route = () => ({ status: 200, body: listPageHtml([], null) });
  for (const query of [
    "artist:mana",
    'artist:"mana"',
    "a:mana",
    'artist:"two words" -artist:other language:japanese',
    "weak:artist:mana$",
    '"artist:mana"',
    '"an artist:mana reference"',
    '"a language:japanese phrase"',
  ]) {
    await ehentaiProvider.search(query, 25);
  }
  const queries = listRequests().map((r) =>
    new URL(`https://exhentai.org${r.path}`).searchParams.get("f_search")
  );
  assert.deepEqual(queries, [
    'artist:"mana" language:english$',
    'artist:"mana" language:english$',
    'a:"mana" language:english$',
    'artist:"two words" -artist:"other" language:japanese',
    'weak:artist:"mana$" language:english$',
    '"artist:mana" language:english$',
    '"an artist:mana reference" language:english$',
    '"a language:japanese phrase" language:english$',
  ]);
});

test("unified E-Hentai queries preserve multi-word artists and group filters", () => {
  const parsed = parseCommonQuery(
    'artist:"two words" group:"a circle" language:english'
  );
  assert.ok(parsed.query);
  const compiled = compileEhentai(parsed.query!);
  assert.equal(compiled.query, 'artist:"two words$" group:"a circle$"');
  assert.equal(compiled.language, "english");
  const excluded = parseCommonQuery('-artist:"two words" "artist:mana"');
  assert.equal(
    compileEhentai(excluded.query!).query,
    '-artist:"two words$" "artist:mana"'
  );
  // A shared artist filter is an exact tag match: artist:"mana" must not also
  // match the E-Hentai artist tag "soguni mana".
  assert.equal(
    compileEhentai(parseCommonQuery('artist:"mana"').query!).query,
    'artist:"mana$"'
  );
  assert.equal(
    compileEhentai(parseCommonQuery("artist:mana -parody:fate").query!).query,
    'artist:"mana$" -parody:"fate$"'
  );
  assert.match(parseCommonQuery('unknown:"two words"').error!, /not available/);
});

test("a 50-result chunk splits metadata into batches of at most 25 entries", async () => {
  resetRequests();
  const galleries = Array.from({ length: 50 }, (_, i) => ({
    gid: String(3100000 + i),
    token: i.toString(16).padStart(10, "0"),
    title: `Gallery ${i}`,
    pages: i + 1,
    language: "english",
    date: "2026-11-01 00:00",
  }));
  route = (hostname, _path, _method, body) => {
    if (hostname === "api.e-hentai.org") {
      const pairs: Array<[number, string]> = JSON.parse(body!).gidlist;
      assert.ok(pairs.length <= 25);
      return {
        status: 200,
        contentType: "application/json",
        body: gdataJson(
          galleries
            .filter((g) =>
              pairs.some(
                ([gid, token]) => gid === Number(g.gid) && token === g.token
              )
            )
            .map((g) => ({
              ...g,
              language: "english",
              uploadedTs: "1763278440",
            }))
        ),
      };
    }
    return { status: 200, body: listPageHtml(galleries, null) };
  };
  const chunk = await searchChunk("batch", null, 50);
  assert.equal(chunk.items.length, 50);
  assert.equal(gdataRequests().length, 2);
  assert.ok(
    chunk.items.every(
      (g) =>
        g.language === "english" &&
        g.uploadedAt === new Date(1763278440 * 1000).toISOString()
    )
  );
});

test("metadata outages preserve list results and foreign or changed-search continuations are never fetched", async () => {
  const gallery = {
    gid: "3200000",
    token: "1234567890",
    title: "Fallback",
    pages: 9,
    language: "english",
    date: "2026-11-01 00:00",
  };
  for (const nextUrl of [
    "https://attacker.example/?f_search=fallback%20language%3Aenglish%24&next=3200000",
    "https://exhentai.org/?f_search=different&next=3200000",
    "https://exhentai.org/account.php?f_search=fallback%20language%3Aenglish%24&next=3200000",
    "https://exhentai.org:8443/?f_search=fallback%20language%3Aenglish%24&next=3200000",
    "https://user:secret@exhentai.org/?f_search=fallback%20language%3Aenglish%24&next=3200000",
    "https://exhentai.org/?f_search=fallback%20language%3Aenglish%24&next=3200000#top",
  ]) {
    resetRequests();
    route = (hostname) =>
      hostname === "api.e-hentai.org"
        ? { status: 503, body: "Unavailable" }
        : { status: 200, body: listPageHtml([gallery], nextUrl) };
    const chunk = await searchChunk("fallback", null, 25);
    assert.equal(chunk.items[0]?.title, "Fallback");
    assert.equal(chunk.items[0]?.pageCount, 9);
    assert.equal(chunk.exhausted, true);
    assert.equal(chunk.nextCursor, null);
    assert.equal(listRequests().length, 1);
  }
});

test("a cursor from an older account revision is rejected after an account change", async () => {
  resetRequests();
  const page: FixtureGallery[] = [
    {
      gid: "5555555",
      token: "dddddddddd",
      title: "Rev Gallery",
      pages: 3,
      language: "English",
      date: "2026-11-15 12:34",
    },
  ];
  const nextUrl =
    "https://exhentai.org/?f_search=rev%20language%3Aenglish%24&next=5555555";
  route = (hostname) => {
    if (hostname === "api.e-hentai.org") {
      return {
        status: 200,
        body: gdataJson([
          {
            gid: "5555555",
            token: "dddddddddd",
            language: "English",
            pages: 3,
            uploadedTs: "1763278440",
          },
        ]),
        contentType: "application/json",
      };
    }
    return { status: 200, body: listPageHtml(page, nextUrl) };
  };
  const chunk = await searchChunk("rev", null, 5);
  assert.ok(chunk.nextCursor);

  // Save a new session: the revision changes and the old cursor dies.
  saveEhentaiAccount({
    site: "exhentai",
    session: { ...SESSION, ipb_pass_hash: "1111111111111111" },
    expectedRevision: 1,
  });
  await assert.rejects(
    searchChunk("rev", chunk.nextCursor!, 5),
    (error: unknown) =>
      error instanceof Error && /no longer valid/.test(error.message)
  );
});

// ---------------- direct gallery lookup ----------------

/** A gdata response for one gallery, with the fields a search row needs. */
function directGdataJson(gid: string, token: string, tags: string[]): string {
  return JSON.stringify({
    gmetadata: [
      {
        gid: Number(gid),
        token,
        title: "Direct &amp; Pasted Gallery",
        title_jpn: "",
        category: "Doujinshi",
        thumb: `https://ehgt.org/t/${gid}_l.webp`,
        filecount: "21",
        posted: "1763278440",
        tags,
      },
    ],
  });
}

/** Serve gdata for direct lookups; any list page is a test failure. */
function routeDirectLookup(gid: string, token: string, tags: string[]): void {
  route = (hostname, requestPath) => {
    if (hostname === "api.e-hentai.org")
      return {
        status: 200,
        contentType: "application/json",
        body: directGdataJson(gid, token, tags),
      };
    if (requestPath.startsWith("/?"))
      return {
        status: 200,
        body: listPageHtml(
          [
            {
              gid: "1212121",
              token: "abababab12",
              title: "A list result, not the pasted gallery",
              pages: 4,
              language: "English",
              date: "2026-11-15 12:34",
            },
          ],
          null
        ),
      };
    return { status: 404, body: "no route" };
  };
}

const searchListRequests = (): Array<{ hostname: string; path: string }> =>
  requests.filter((r) => r.hostname !== "api.e-hentai.org");

test("searching an E-Hentai gallery URL returns exactly that gallery without a list search", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routeDirectLookup("4335420", "0c4a972ea6", [
    "artist:konboi",
    "language:english",
  ]);

  const results = await ehentaiProvider.search(
    "https://e-hentai.org/g/4335420/0c4a972ea6/",
    25
  );

  assert.deepEqual(searchListRequests(), []);
  assert.equal(results.length, 1);
  const [row] = results;
  assert.equal(row.source, "ehentai");
  assert.equal(row.site, "e-hentai");
  assert.equal(row.galleryId, "4335420-0c4a972ea6");
  assert.equal(row.title, "Direct & Pasted Gallery");
  assert.equal(row.url, "https://e-hentai.org/g/4335420/0c4a972ea6/");
  assert.equal(row.coverUrl, "https://ehgt.org/t/4335420_l.webp");
  assert.equal(row.language, "english");
  assert.equal(row.pageCount, 21);
  assert.deepEqual(row.artists, ["konboi"]);
  assert.equal(row.uploadedAt, new Date(1763278440 * 1000).toISOString());
});

test("an ExHentai gallery URL or a bare gallery ID also returns that one gallery", async () => {
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  // A gallery each: a gallery looked up before is answered from the cache.
  for (const [query, gid, token] of [
    ["https://exhentai.org/g/4335421/1D5B083FB7", "4335421", "1d5b083fb7"],
    // The account's site (ExHentai) hosts a bare ID.
    ["  4335422-2e6c194ac8 ", "4335422", "2e6c194ac8"],
  ]) {
    resetRequests();
    routeDirectLookup(gid, token, ["language:english"]);
    const results = await ehentaiProvider.search(query, 25);
    assert.deepEqual(searchListRequests(), [], query);
    assert.deepEqual(
      results.map((r) => [r.galleryId, r.site, r.url]),
      [
        [
          `${gid}-${token}`,
          "exhentai",
          `https://exhentai.org/g/${gid}/${token}/`,
        ],
      ],
      query
    );
    assert.deepEqual(JSON.parse(gdataRequests()[0].body!), {
      method: "gdata",
      gidlist: [[Number(gid), token]],
      namespace: 1,
    });
  }
});

test("a direct gallery lookup returns a gallery that carries a banned tag", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["artist:konboi", "big breasts"],
  });
  routeDirectLookup("4335423", "3f7d2a5bd9", [
    "artist:konboi",
    "female:big breasts",
    "language:english",
  ]);

  const results = await ehentaiProvider.search("4335423-3f7d2a5bd9", 25);

  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["4335423-3f7d2a5bd9"]
  );
  assert.deepEqual(results[0].artists, ["konboi"]);
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
});

test("lookalike gallery URLs and malformed IDs are searched as text", async () => {
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routeDirectLookup("4335420", "0c4a972ea6", ["language:english"]);

  for (const query of [
    "https://e-hentai.org.example.com/g/4335420/0c4a972ea6/",
    "https://g.e-hentai.org/g/4335420/0c4a972ea6/",
    "http://e-hentai.org/g/4335420/0c4a972ea6/",
    "https://e-hentai.org/g/4335420/0c4a972ezz/",
    "https://exhentai.org/g/4335420/0c4a97/",
    "4335420-0c4a972ezz",
    "4335420",
  ]) {
    resetRequests();
    const results = await ehentaiProvider.search(query, 25);
    const [list] = listRequests();
    assert.ok(list, `${query} must run as a list search`);
    assert.equal(
      new URL(`https://exhentai.org${list.path}`).searchParams.get("f_search"),
      `${query} language:english$`
    );
    assert.deepEqual(
      results.map((r) => r.galleryId),
      ["1212121-abababab12"],
      query
    );
  }
});

test("the chunked search returns a pasted gallery as one exhausted chunk", async () => {
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["artist:konboi"],
  });
  routeDirectLookup("4335424", "4a8e3b6ce0", [
    "artist:konboi",
    "language:english",
  ]);

  for (const query of [
    "https://e-hentai.org/g/4335424/4a8e3b6ce0/",
    "https://exhentai.org/g/4335424/4a8e3b6ce0/",
    "4335424-4a8e3b6ce0",
  ]) {
    resetRequests();
    const chunk = await searchChunk(query, null, 25);
    assert.deepEqual(searchListRequests(), [], query);
    assert.deepEqual(
      chunk.items.map((r) => r.galleryId),
      ["4335424-4a8e3b6ce0"],
      query
    );
    assert.equal(chunk.exhausted, true);
    assert.equal(chunk.nextCursor, null);
  }
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
});

test("a pasted gallery that is unavailable is reported, not searched as text", async () => {
  resetRequests();
  route = (hostname) =>
    hostname === "api.e-hentai.org"
      ? {
          status: 200,
          contentType: "application/json",
          body: gdataJson([
            {
              gid: "4335425",
              token: "5b9f4c7df1",
              language: "",
              pages: 0,
              uploadedTs: "0",
              error: "Key missing, or incorrect key provided.",
            },
          ]),
        }
      : { status: 404, body: "no route" };

  await assert.rejects(
    ehentaiProvider.search("https://e-hentai.org/g/4335425/5b9f4c7df1/", 25),
    (error: unknown) =>
      error instanceof Error && /unavailable or was removed/.test(error.message)
  );
  assert.deepEqual(searchListRequests(), []);
});

// ---------------- getGallery ----------------

test("gallery metadata uses current IDs, canonical tag names, CSS covers, and sprite viewer links", () => {
  const parsed = parseEhentaiGalleryPage(
    galleryPageHtml("4334310", "35c596672d", ["1", "2"]),
    "https://exhentai.org/g/4334310/35c596672d/"
  );
  assert.equal(parsed.title, "Fixture Gallery");
  assert.equal(parsed.category, "Doujinshi");
  assert.equal(parsed.pageCount, 2);
  assert.deepEqual(
    parsed.artists,
    ["konboi"],
    "display aliases do not become part of the canonical artist name"
  );
  assert.deepEqual(parsed.pageRefs, [
    "https://exhentai.org/s/35c5966701/4334310-1",
    "https://exhentai.org/s/35c5966702/4334310-2",
  ]);
  assert.equal(parsed.nextUrl, null);
});

test("viewer parsing selects the primary image and rejects navigation-only or quota pages", () => {
  const imageUrl =
    "https://images.hath.network:10692/h/image.webp?key=abc&amp;page=1";
  assert.equal(
    parseEhentaiViewerImage(
      viewerPageHtml(imageUrl),
      "https://exhentai.org/s/35c5966701/4334310-1"
    ),
    "https://images.hath.network:10692/h/image.webp?key=abc&page=1"
  );
  for (const html of [
    '<img src="https://ehgt.org/g/navigation.jpg">',
    '<img id="img" src="https://ehgt.org/g/509.gif">',
    "<p>You have exceeded your image viewing limits.</p>",
    '<img id="img" src="http://images.hath.network/insecure.webp">',
  ])
    assert.throws(
      () =>
        parseEhentaiViewerImage(
          html,
          "https://e-hentai.org/s/35c5966701/4334310-1"
        ),
      /primary image|quota/
    );
});

test("getGallery parses the info page and exposes ordered lazy page refs", async () => {
  resetRequests();
  route = (_hostname, requestPath) => {
    if (requestPath.startsWith("/g/")) {
      return {
        status: 200,
        body: galleryPageHtml("6666666", "eeeeeeeeee", ["1", "2", "3"]),
      };
    }
    if (requestPath.startsWith("/s/")) {
      return {
        status: 200,
        body: viewerPageHtml("https://i1.hathost.com/file/abc123/image.png"),
      };
    }
    return { status: 404, body: "nope" };
  };

  const gallery = await ehentaiProvider.getGallery(
    "https://exhentai.org/g/6666666/eeeeeeeeee/"
  );
  assert.equal(gallery.source, "ehentai");
  assert.equal(gallery.site, "exhentai");
  assert.equal(gallery.galleryId, "6666666-eeeeeeeeee");
  assert.equal(gallery.title, "Fixture Gallery");
  assert.equal(gallery.titleAlt, "オリジナル・タイトル");
  assert.equal(gallery.series, "some series");
  assert.equal(gallery.language, "English");
  assert.equal(gallery.uploadedAt, "2026-11-15T12:34:00.000Z");
  assert.deepEqual(gallery.artists, ["konboi"]);
  assert.deepEqual(gallery.groups, ["group a"]);
  assert.deepEqual(gallery.tags, [
    "konboi",
    "group a",
    "some series",
    "big breasts",
  ]);
  assert.deepEqual(gallery.tagNamespaces, [
    "artist",
    "group",
    "parody",
    "female",
  ]);
  assert.equal(gallery.pageCount, 3);
  assert.deepEqual(gallery.pages, [
    "https://exhentai.org/s/eeeeeeee01/6666666-1",
    "https://exhentai.org/s/eeeeeeee02/6666666-2",
    "https://exhentai.org/s/eeeeeeee03/6666666-3",
  ]);
  assert.equal(gallery.coverUrl, "https://ehgt.org/w/cover.webp");
  assert.ok(gallery.resolvePageUrl, "lazy resolution must be exposed");

  const resolved = await gallery.resolvePageUrl!(1);
  assert.equal(resolved?.url, "https://i1.hathost.com/file/abc123/image.png");
  // The viewer page was fetched only for the one requested page.
  const viewerFetches = requests.filter(
    (r) => r.hostname === "exhentai.org" && r.path.startsWith("/s/")
  );
  assert.equal(viewerFetches.length, 1);

  // A bare gid-token is also accepted.
  const byId = await ehentaiProvider.getGallery("6666666-eeeeeeeeee");
  assert.equal(byId.galleryId, "6666666-eeeeeeeeee");
});

test("an ExHentai gallery link still resolves against ExHentai after the account switches back to E-Hentai", async () => {
  saveEhentaiAccount({
    site: "e-hentai",
    expectedRevision: getAccountRevision(),
  });
  try {
    resetRequests();
    route = (_hostname, requestPath) =>
      requestPath.startsWith("/g/")
        ? {
            status: 200,
            body: galleryPageHtml("6666666", "eeeeeeeeee", ["1", "2"]),
          }
        : { status: 404, body: "nope" };
    const gallery = await ehentaiProvider.getGallery(
      "https://exhentai.org/g/6666666/eeeeeeeeee/"
    );
    assert.equal(gallery.site, "exhentai");
    assert.deepEqual(
      [...new Set(requests.map((r) => r.hostname))],
      ["exhentai.org"]
    );
  } finally {
    saveEhentaiAccount({
      site: "exhentai",
      expectedRevision: getAccountRevision(),
    });
  }
});

test("getGallery follows thumbnail pagination and includes every image without fetching viewer pages", async () => {
  resetRequests();
  const url = "https://exhentai.org/g/6666667/eeeeeeeeef/";
  route = (_hostname, requestPath) => {
    const p = new URL(`https://exhentai.org${requestPath}`).searchParams.get(
      "p"
    );
    const numbers = p === null ? ["1", "2"] : p === "1" ? ["3", "4"] : ["5"];
    const next = p === "2" ? null : `${url}?p=${p === null ? 1 : 2}`;
    return {
      status: 200,
      body: galleryPageHtml("6666667", "eeeeeeeeef", numbers, 5, next),
    };
  };
  const gallery = await ehentaiProvider.getGallery(url);
  assert.equal(gallery.pageCount, 5);
  assert.deepEqual(
    gallery.pages.map((p) => Number(p.split("-").at(-1))),
    [1, 2, 3, 4, 5]
  );
  assert.deepEqual(
    requests.map((r) => r.path),
    [
      "/g/6666667/eeeeeeeeef/",
      "/g/6666667/eeeeeeeeef/?p=1",
      "/g/6666667/eeeeeeeeef/?p=2",
    ]
  );
});

test("getGallery rejects truncated lists and unsafe thumbnail continuations before fetching them", async () => {
  const url = "https://exhentai.org/g/6666667/eeeeeeeeef/";
  for (const next of [
    null,
    "https://attacker.example/g/6666667/eeeeeeeeef/?p=1",
    `${url}?p=2`,
    `${url}?p=0`,
    "https://exhentai.org/g/6666668/eeeeeeeeef/?p=1",
  ]) {
    resetRequests();
    route = () => ({
      status: 200,
      body: galleryPageHtml("6666667", "eeeeeeeeef", ["1", "2"], 3, next),
    });
    await assert.rejects(
      ehentaiProvider.getGallery(url),
      /incomplete|continuation/
    );
    assert.equal(requests.length, 1);
  }
});

test("getGallery rejects gaps and image references from a different gallery", async () => {
  for (const body of [
    galleryPageHtml("6666667", "eeeeeeeeef", ["1", "3"], 3),
    galleryPageHtml("6666668", "eeeeeeeeef", ["1", "2"]),
  ]) {
    route = () => ({ status: 200, body });
    await assert.rejects(
      ehentaiProvider.getGallery("6666667-eeeeeeeeef"),
      /incomplete or out of order/
    );
  }
});

test("getGallery refuses an incomplete or repeated image list as complete", async () => {
  resetRequests();
  route = (_hostname, requestPath) => {
    if (requestPath.startsWith("/g/")) {
      return {
        status: 200,
        body: galleryPageHtml("7777777", "ffffffffffff", ["1", "2", "2"]),
      };
    }
    return { status: 404, body: "nope" };
  };
  await assert.rejects(
    ehentaiProvider.getGallery("7777777-ffffffffffff"),
    (error: unknown) =>
      error instanceof Error && /incomplete or out of order/.test(error.message)
  );
});

test("getGallery reports unavailable galleries without substituting another revision", async () => {
  resetRequests();
  route = () => ({ status: 404, body: "<html><body>Not found</body></html>" });
  await assert.rejects(
    ehentaiProvider.getGallery("9999999-000000000000"),
    (error: unknown) =>
      error instanceof Error && /unavailable or was removed/.test(error.message)
  );
});

// ---------------- paged search ----------------

const searchPage = ehentaiProvider.searchPage;
if (!searchPage)
  throw new Error("ehentaiProvider must implement the searchPage seam");

/** `count` English galleries with gids from `firstGid`, in site order. */
function pagedFixtures(firstGid: number, count: number): FixtureGallery[] {
  return Array.from({ length: count }, (_, i) => ({
    gid: String(firstGid + i),
    token: (firstGid + i).toString(16).padStart(10, "0"),
    title: `Paged ${firstGid + i}`,
    pages: 10,
    language: "English",
    date: "2026-11-01 00:00",
  }));
}

/**
 * Serve `pages` as one search's list-page sequence. Each page links to the
 * next through the site's own `next=<last gid>` continuation, on the host and
 * with the f_search text that was requested. gdata answers with `extra`
 * metadata (tags, languages) for chosen gids.
 */
function routePagedSearch(
  pages: FixtureGallery[][],
  extra: Record<string, { tags?: string[]; language?: string }> = {}
): void {
  const all = pages.flat();
  route = (hostname, requestPath, _method, formBody) => {
    if (hostname === "api.e-hentai.org") {
      const gids = (
        JSON.parse(formBody!) as { gidlist: Array<[number, string]> }
      ).gidlist.map((g) => String(g[0]));
      return {
        status: 200,
        contentType: "application/json",
        body: gdataJson(
          all
            .filter((g) => gids.includes(g.gid))
            .map((g) => ({
              gid: g.gid,
              token: g.token,
              language: extra[g.gid]?.language ?? "English",
              pages: g.pages,
              uploadedTs: "1763278440",
              tags: extra[g.gid]?.tags,
            }))
        ),
      };
    }
    const url = new URL(`https://${hostname}${requestPath}`);
    const continuedAfter = url.searchParams.get("next");
    const index = continuedAfter
      ? pages.findIndex((page) => page.at(-1)?.gid === continuedAfter) + 1
      : 0;
    const page = pages[index] ?? [];
    let nextUrl: string | null = null;
    if (index + 1 < pages.length) {
      const next = new URL(`https://${hostname}/`);
      next.searchParams.set("f_search", url.searchParams.get("f_search")!);
      next.searchParams.set("next", page.at(-1)!.gid);
      nextUrl = next.toString();
    }
    return { status: 200, body: listPageHtml(page, nextUrl) };
  };
}

test("paging 25 at a time walks three linked list pages, returning every gallery once in site order", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  const pages = [
    pagedFixtures(6100001, 30),
    pagedFixtures(6100031, 30),
    pagedFixtures(6100061, 15),
  ];
  routePagedSearch(pages);

  const seen: string[] = [];
  const totals: number[] = [];
  for (let offset = 0; offset < 75; offset += 25) {
    const page = await searchPage("walk", offset, 25);
    assert.equal(page.items.length, 25);
    seen.push(...page.items.map((r) => r.galleryId));
    totals.push(page.total);
  }

  assert.deepEqual(
    seen,
    pages.flat().map((g) => `${g.gid}-${g.token}`)
  );
  assert.equal(listRequests().length, 3, "one request per site page");
  // Lower bound one past the loaded rows until the last site page is read.
  assert.deepEqual(totals, [31, 61, 75]);
  const end = await searchPage("walk", 75, 25);
  assert.deepEqual(end, { items: [], total: 75 });
  assert.equal(listRequests().length, 3, "a finished walk is not re-fetched");
});

test("paging back to an earlier page returns the same galleries without re-walking from the start", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routePagedSearch([pagedFixtures(6200001, 30), pagedFixtures(6200031, 30)]);

  const first = await searchPage("back", 0, 25);
  const second = await searchPage("back", 25, 25);
  assert.equal(listRequests().length, 2);
  resetRequests();

  assert.deepEqual((await searchPage("back", 0, 25)).items, first.items);
  assert.deepEqual((await searchPage("back", 25, 25)).items, second.items);
  assert.deepEqual(requests, [], "no list page or gdata is fetched again");
});

test("bans and the language check apply to galleries from later site pages", async () => {
  resetRequests();
  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["female:futanari"],
  });
  const pages = [pagedFixtures(6300001, 30), pagedFixtures(6300031, 30)];
  routePagedSearch(pages, {
    "6300040": { tags: ["female:futanari"] },
    "6300041": { tags: ["male:futanari"] },
    "6300042": { language: "Chinese" },
  });

  const rows = [
    ...(await searchPage("filtered", 0, 25)).items,
    ...(await searchPage("filtered", 25, 25)).items,
    ...(await searchPage("filtered", 50, 25)).items,
  ].map((r) => r.galleryId.split("-")[0]);

  assert.equal(rows.length, 58);
  assert.ok(!rows.includes("6300040"), "a banned tag on page 2 is dropped");
  assert.ok(!rows.includes("6300042"), "a known non-English row is dropped");
  assert.ok(rows.includes("6300041"), "the other namespace is kept");
  assert.equal(listRequests().length, 2);
  const continued = new URL(`https://exhentai.org${listRequests()[1].path}`);
  assert.match(
    continued.searchParams.get("f_search")!,
    /-female:"futanari\$"/,
    "the continuation keeps the banned-term query text"
  );
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
});

test("the query for an artist's uncensored-marked galleries names its own language and keeps a result marked only in its title", async () => {
  const { ehentaiDescriptor, ehentaiLanguageTerms } =
    await import("../src/contracts/doujinProviders/ehentai.js");
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  // As e-hentai.org answered on 2026-12-02: the search returns a gallery that
  // carries `other:uncensored` and one marked only in its title.
  const galleries: FixtureGallery[] = [
    {
      gid: "6600001",
      token: "66aaaaaaaa",
      title: "[Lantern Keeper] The Lantern Keeper [English]",
      pages: 20,
      language: "English",
      date: "2026-11-01 00:00",
    },
    {
      gid: "6600002",
      token: "66bbbbbbbb",
      title: "[Lantern Keeper] Moth and Flame [English] [Decensored]",
      pages: 22,
      language: "English",
      date: "2026-11-01 00:00",
    },
  ];
  routePagedSearch([galleries], {
    "6600001": { tags: ["other:uncensored"] },
  });
  const sentLanguages = () =>
    ehentaiLanguageTerms(
      new URL(`https://exhentai.org${listRequests()[0].path}`).searchParams.get(
        "f_search"
      )!
    );

  const { items, total } = await searchPage(
    ehentaiDescriptor.uncensoredArtistQuery("Lantern Keeper"),
    0,
    100
  );

  assert.equal(total, 2);
  assert.deepEqual(
    items.map(({ galleryId, title, tags, language }) => ({
      galleryId,
      title,
      tags,
      language,
    })),
    [
      {
        galleryId: "6600001-66aaaaaaaa",
        title: "[Lantern Keeper] The Lantern Keeper [English]",
        tags: ["uncensored", "English"],
        language: "English",
      },
      {
        galleryId: "6600002-66bbbbbbbb",
        title: "[Lantern Keeper] Moth and Flame [English] [Decensored]",
        tags: ["English"],
        language: "English",
      },
    ]
  );
  // The query names the default language itself, so none is added to it.
  assert.deepEqual(sentLanguages(), ['language:"english$"']);

  resetRequests();
  routePagedSearch([[]]);
  await searchPage(
    ehentaiDescriptor.uncensoredArtistQuery("Lantern Keeper", "Japanese"),
    0,
    100
  );
  assert.deepEqual(sentLanguages(), ['language:"japanese$"']);
});

const queriesFor = (artists: string[], language = "english") =>
  ehentaiProvider.uncensoredArtistsQueries!(artists, language);

test("a search for several artists' uncensored-marked galleries stays within the length E-Hentai reads, banned tags included", async () => {
  const artists = Array.from({ length: 30 }, (_, i) => `sample artist ${i}`);
  const most = () => {
    let count = 0;
    while (queriesFor(artists.slice(0, count + 1))) count++;
    return count;
  };
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  assert.deepEqual(queriesFor(["Lantern Keeper", 'Mo"th$'], "japanese"), [
    'uncensored l:"japanese$" ~a:"Lantern Keeper$" ~a:"Moth$"',
    'decensored -o:uncensored$ l:"japanese$" ~a:"Lantern Keeper$" ~a:"Moth$"',
  ]);
  const without = most();
  assert.ok(without >= 5, `${without} artists fit`);

  setDownloaderSettings({
    ...getDownloaderSettings(),
    ehentaiBannedTags: ["female:sample banned tag"],
  });
  const withBan = most();
  assert.ok(withBan > 0 && withBan < without, `${withBan} artists fit`);
  resetRequests();
  routePagedSearch([[]]);
  for (const query of queriesFor(artists.slice(0, withBan))!)
    await searchPage(query, 0, 100);
  const sent = listRequests().map(({ path: address }) =>
    new URL(`https://e-hentai.org${address}`).searchParams.get("f_search")!
  );
  assert.equal(sent.length, 2);
  for (const query of sent) {
    assert.ok(query.length <= 200, `${query.length} characters`);
    assert.match(query, /-female:"sample banned tag\$"/);
  }

  assert.equal(queriesFor(["x".repeat(200)]), null);
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
});

/** Hosts of the list requests that started a walk (no continuation). */
const firstPages = (): string[] =>
  requests
    .filter((r) => r.path.startsWith("/?f_search="))
    .filter((r) => !new URL(`https://x${r.path}`).searchParams.has("next"))
    .map((r) => r.hostname);

test("changing the saved account's revision or site starts a fresh walk", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routePagedSearch([pagedFixtures(6400001, 30), pagedFixtures(6400031, 30)]);

  await searchPage("account", 0, 25);
  await searchPage("account", 0, 25);
  assert.deepEqual(firstPages(), ["exhentai.org"], "the walk is cached");

  saveEhentaiAccount({
    site: "exhentai",
    session: { ...SESSION, ipb_pass_hash: "2222222222222222" },
    expectedRevision: getAccountRevision(),
  });
  await searchPage("account", 0, 25);
  assert.deepEqual(
    firstPages(),
    ["exhentai.org", "exhentai.org"],
    "a new account revision walks again from the first list page"
  );

  saveEhentaiAccount({
    site: "e-hentai",
    expectedRevision: getAccountRevision(),
  });
  try {
    const page = await searchPage("account", 0, 25);
    assert.deepEqual(firstPages(), [
      "exhentai.org",
      "exhentai.org",
      "e-hentai.org",
    ]);
    assert.ok(page.items.every((r) => r.site === "e-hentai"));
  } finally {
    saveEhentaiAccount({
      site: "exhentai",
      expectedRevision: getAccountRevision(),
    });
  }
});

test("a gallery URL or ID searched through the paged path returns that single gallery with total 1", async () => {
  resetRequests();
  routeDirectLookup("4335420", "0c4a972ea6", ["language:english"]);

  const byUrl = await searchPage(
    "https://exhentai.org/g/4335420/0c4a972ea6/",
    0,
    25
  );
  assert.equal(byUrl.total, 1);
  assert.deepEqual(
    byUrl.items.map((r) => r.galleryId),
    ["4335420-0c4a972ea6"]
  );
  assert.deepEqual(await searchPage("4335420-0c4a972ea6", 25, 25), {
    items: [],
    total: 1,
  });
  assert.deepEqual(searchListRequests(), [], "no list search is made");
});

test("the single-source search route pages past the first 50 E-Hentai results", async () => {
  const { api } = await import("../src/routes/api.js");
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routePagedSearch([pagedFixtures(6500001, 50), pagedFixtures(6500051, 20)]);

  const ids = new Set<string>();
  let total = 0;
  for (let offset = 0; offset < 100; offset += 25) {
    const response = await api.request("/doujin/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: "ehentai", query: "route", offset }),
    });
    assert.equal(response.status, 200);
    const page = (await response.json()) as {
      items: Array<{ galleryId: string }>;
      total: number;
    };
    for (const item of page.items) ids.add(item.galleryId);
    total = page.total;
  }
  assert.equal(ids.size, 70);
  assert.equal(total, 70);
});

// ---------------- limits, bans and cancellation on the search path ----------------

const { EhentaiUpstreamError } =
  await import("../src/downloader/ehentaiClient.js");

/** What a search rejects with: the failure's kind and its message for the user. */
async function searchFailure(
  search: Promise<unknown>
): Promise<{ kind: string; message: string }> {
  try {
    await search;
  } catch (error) {
    assert.ok(error instanceof EhentaiUpstreamError, String(error));
    return { kind: error.kind, message: error.message };
  }
  throw new Error("The search did not fail");
}

test("a search says so when E-Hentai reports an exhausted quota or too many requests", async () => {
  route = () => ({ status: 509, body: "" });
  assert.deepEqual(await searchFailure(searchPage("limit quota", 0, 25)), {
    kind: "quota",
    message: "The E-Hentai quota is exhausted for this account.",
  });
  assert.equal(
    (await searchFailure(ehentaiProvider.search("limit quota", 25))).kind,
    "quota"
  );

  route = () => ({ status: 429, body: "" });
  assert.deepEqual(await searchFailure(searchPage("limit pace", 0, 25)), {
    kind: "rate-limited",
    message: "E-Hentai is rate-limiting searches. Try again in a few minutes.",
  });

  // Any other refusal is still the search host being unavailable.
  route = () => ({ status: 503, body: "" });
  assert.equal(
    (await searchFailure(searchPage("limit outage", 0, 25))).kind,
    "unavailable"
  );
});

test("a search says so when E-Hentai has temporarily banned the address, with how long the ban lasts", async () => {
  route = () => ({
    status: 200,
    body: "Your IP address has been temporarily banned for excessive pageloads which indicates that you are using automated mirroring/harvesting software. The ban expires in 59 minutes and 36 seconds",
  });
  assert.deepEqual(await searchFailure(searchPage("ban timed", 0, 25)), {
    kind: "banned",
    message:
      "E-Hentai has temporarily banned this IP address for sending too many requests. The ban ends in 59 minutes and 36 seconds.",
  });

  // A ban notice with no readable duration is still reported as a ban.
  route = () => ({
    status: 200,
    body: "Your IP address has been temporarily banned for excessive pageloads.",
  });
  assert.deepEqual(await searchFailure(searchPage("ban untimed", 0, 25)), {
    kind: "banned",
    message:
      "E-Hentai has temporarily banned this IP address for sending too many requests.",
  });
});

const FAST_GATE = { minGapMs: 5, maxConcurrent: 4 };
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
/** How a search ended within a second: "answered", the error's name, or "still waiting". */
const outcomeOf = (search: Promise<unknown>) =>
  Promise.race([
    search.then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.name : String(error))
    ),
    pause(1000).then(() => "still waiting"),
  ]);

test("cancelling a paged search takes effect while it waits on the request gate", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routePagedSearch([pagedFixtures(6600001, 10)]);
  // One list request a minute: the second search has to wait its turn.
  resetEhentaiGate({
    html: { minGapMs: 60_000, maxConcurrent: 1 },
    api: FAST_GATE,
    image: FAST_GATE,
  });
  try {
    await searchPage("gate first", 0, 25);
    const cancel = new AbortController();
    const waiting = outcomeOf(
      searchPage("gate second", 0, 25, undefined, { signal: cancel.signal })
    );
    await pause(30);

    cancel.abort();

    assert.equal(await waiting, "AbortError");
    assert.equal(listRequests().length, 1, "the cancelled search sent nothing");
  } finally {
    resetEhentaiGate({ html: FAST_GATE, api: FAST_GATE, image: FAST_GATE });
  }
});

test("a paged search that shares a read with a cancelled one is still answered", async () => {
  resetRequests();
  setDownloaderSettings({ ...getDownloaderSettings(), ehentaiBannedTags: [] });
  routePagedSearch([pagedFixtures(6700001, 10)]);
  resetEhentaiGate({
    html: { minGapMs: 150, maxConcurrent: 1 },
    api: FAST_GATE,
    image: FAST_GATE,
  });
  try {
    await searchPage("shared first", 0, 25);
    const cancel = new AbortController();
    const cancelled = outcomeOf(
      searchPage("shared second", 0, 25, undefined, { signal: cancel.signal })
    );
    const other = searchPage("shared second", 0, 25);
    await pause(20);

    cancel.abort();

    assert.equal(await cancelled, "AbortError");
    assert.equal((await other).items.length, 10);
  } finally {
    resetEhentaiGate({ html: FAST_GATE, api: FAST_GATE, image: FAST_GATE });
  }
});

test("the query for an artist's uncensored-marked galleries in a language E-Hentai has no tag for finds nothing, and is not refused", async () => {
  const { ehentaiDescriptor } =
    await import("../src/contracts/doujinProviders/ehentai.js");
  resetRequests();
  route = () => ({
    status: 200,
    body: '<html><body><form action="https://exhentai.org/" method="get"><input name="f_search"></form><p>No hits found</p></body></html>',
  });

  const page = await searchPage(
    ehentaiDescriptor.uncensoredArtistQuery("Sample Artist", "klingon"),
    0,
    100
  );

  assert.deepEqual(page, { items: [], total: 0 });
  assert.equal(
    new URL(`https://exhentai.org${listRequests()[0].path}`).searchParams.get(
      "f_search"
    ),
    'artist:"Sample Artist$" ~uncensored ~decensored language:"klingon$"'
  );
});

// ---------------- a paged search that requires metadata ----------------

/** One list page of `galleries`; the metadata host answers as `metadata` says. */
function routeOneListPage(
  galleries: FixtureGallery[],
  metadata: "answers" | 429 | 503
): void {
  route = (hostname) => {
    if (hostname !== "api.e-hentai.org")
      return { status: 200, body: listPageHtml(galleries, null) };
    if (metadata !== "answers") return { status: metadata, body: "" };
    return {
      status: 200,
      contentType: "application/json",
      body: gdataJson(
        galleries.map((g) => ({
          gid: g.gid,
          token: g.token,
          language: "English",
          pages: g.pages,
          uploadedTs: "1763278440",
          artist: "sample artist",
        }))
      ),
    };
  };
}

test("a paged search that requires metadata fails when the metadata request is refused or unanswered, and one that does not keeps the list results", async () => {
  const galleries = pagedFixtures(6900001, 3);
  for (const [status, kind] of [
    [429, "rate-limited"],
    [503, "unavailable"],
  ] as const) {
    routeOneListPage(galleries, status);

    const required = searchPage(`required ${status}`, 0, 25, undefined, {
      requireMetadata: true,
    });
    assert.equal((await searchFailure(required)).kind, kind);

    const lenient = await searchPage(`lenient ${status}`, 0, 25);
    assert.deepEqual(
      lenient.items.map((item) => [item.title, item.artists]),
      galleries.map((g) => [g.title, []])
    );
  }
});

test("a paged search that requires metadata reads results again that an earlier search returned without it", async () => {
  const galleries = pagedFixtures(6910001, 3);
  routeOneListPage(galleries, 503);
  const without = await searchPage("gaps", 0, 25);
  assert.deepEqual(without.items[0].artists, []);

  routeOneListPage(galleries, "answers");
  const required = await searchPage("gaps", 0, 25, undefined, {
    requireMetadata: true,
  });

  assert.deepEqual(
    required.items.map((item) => item.artists),
    galleries.map(() => ["sample artist"])
  );
});

// ---------------- tag suggestion cache ----------------

const tagSuggestRequests = () =>
  requests.filter(
    (r) =>
      r.path === "/api.php" &&
      (JSON.parse(r.body ?? "{}") as { method?: string }).method ===
        "tagsuggest"
  );

/** Answer each tag suggestion lookup with one artist: `<prefix> one`. */
function routeTagSuggestions(): void {
  route = (_hostname, requestPath, _method, body) => {
    if (requestPath !== "/api.php" || !body)
      return { status: 404, body: "no route" };
    const { text } = JSON.parse(body) as { text: string };
    return {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        tags: { "1": { ns: "artist", tn: `${text.replace(/^\w+:/, "")} one` } },
      }),
    };
  };
}

test("repeating an E-Hentai tag suggestion lookup answers without calling E-Hentai again", async () => {
  resetRequests();
  routeTagSuggestions();

  const first = await ehentaiProvider.suggest!("artist:repeatcache");
  const again = await ehentaiProvider.suggest!("artist:repeatcache");

  assert.deepEqual(
    first.map((s) => s.filter),
    ['artist:"repeatcache one$"']
  );
  assert.deepEqual(again, first);
  assert.equal(tagSuggestRequests().length, 1);
});

test("an E-Hentai tag suggestion is answered from memory for 5 minutes, then asked again", async () => {
  resetRequests();
  routeTagSuggestions();
  // Start well past the lane's last request so pacing never waits on the
  // frozen clock.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  try {
    await ehentaiProvider.suggest!("artist:expirycache");
    mock.timers.tick(5 * 60_000 - 1_000);
    await ehentaiProvider.suggest!("artist:expirycache");
    assert.equal(tagSuggestRequests().length, 1, "still fresh at 4:59");

    mock.timers.tick(2_000);
    const later = await ehentaiProvider.suggest!("artist:expirycache");

    assert.equal(tagSuggestRequests().length, 2, "expired at 5:01");
    assert.deepEqual(
      later.map((s) => s.filter),
      ['artist:"expirycache one$"']
    );
  } finally {
    mock.timers.reset();
    // The lane's last start is in the mocked future: start a fresh lane.
    resetEhentaiGate({ html: FAST_GATE, api: FAST_GATE, image: FAST_GATE });
  }
});

test("concurrent identical E-Hentai tag suggestion lookups share one request", async () => {
  resetRequests();
  routeTagSuggestions();

  const answers = await Promise.all([
    ehentaiProvider.suggest!("artist:sharedlookup"),
    ehentaiProvider.suggest!("artist:sharedlookup"),
    ehentaiProvider.suggest!("artist:sharedlookup", 1),
  ]);

  assert.equal(tagSuggestRequests().length, 1);
  for (const answer of answers)
    assert.deepEqual(
      answer.map((s) => s.filter),
      ['artist:"sharedlookup one$"']
    );
});

test("a failed E-Hentai tag suggestion lookup is not remembered as an empty answer", async () => {
  for (const failure of [
    { status: 503, body: "unavailable" },
    {
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ error: "Temporarily unavailable" }),
    },
  ]) {
    resetRequests();
    routeTagSuggestions();
    const answer = route;
    route = () => failure;
    const failed = await outcomeOf(
      ehentaiProvider.suggest!(`artist:failed${failure.status}`)
    );
    route = answer;

    const retried = await ehentaiProvider.suggest!(
      `artist:failed${failure.status}`
    );

    assert.equal(failed, "EhentaiUpstreamError", `HTTP ${failure.status}`);
    assert.deepEqual(
      retried.map((s) => s.filter),
      [`artist:"failed${failure.status} one$"`]
    );
    assert.equal(tagSuggestRequests().length, 2);
  }
});

/** Run `body` with the API lane busy: each lookup waits `gapMs` for its turn. */
async function withBusyApiLane(
  gapMs: number,
  body: () => Promise<void>
): Promise<void> {
  resetEhentaiGate({
    html: FAST_GATE,
    api: { minGapMs: gapMs, maxConcurrent: 1 },
    image: FAST_GATE,
  });
  try {
    await ehentaiProvider.suggest!(`artist:primer${Math.random()}`);
    await body();
  } finally {
    resetEhentaiGate({ html: FAST_GATE, api: FAST_GATE, image: FAST_GATE });
  }
}

test("an E-Hentai tag suggestion lookup shared with a cancelled one is still answered", async () => {
  resetRequests();
  routeTagSuggestions();
  await withBusyApiLane(150, async () => {
    const cancel = new AbortController();
    const cancelled = outcomeOf(
      ehentaiProvider.suggest!(
        "artist:sharedcancel",
        10,
        undefined,
        cancel.signal
      )
    );
    const other = ehentaiProvider.suggest!("artist:sharedcancel");
    await pause(20);

    cancel.abort();

    assert.equal(await cancelled, "AbortError");
    assert.deepEqual(
      (await other).map((s) => s.filter),
      ['artist:"sharedcancel one$"']
    );
  });
});

test("an E-Hentai tag suggestion lookup made right after a cancelled one is answered", async () => {
  resetRequests();
  routeTagSuggestions();
  await withBusyApiLane(150, async () => {
    const cancel = new AbortController();
    const cancelled = outcomeOf(
      ehentaiProvider.suggest!("artist:retyped", 10, undefined, cancel.signal)
    );
    await pause(20);

    cancel.abort();
    const retyped = outcomeOf(ehentaiProvider.suggest!("artist:retyped"));

    assert.equal(await cancelled, "AbortError");
    assert.equal(await retyped, "answered");
    assert.deepEqual(
      (await ehentaiProvider.suggest!("artist:retyped")).map((s) => s.filter),
      ['artist:"retyped one$"'],
      "the answer, not an empty one, is remembered"
    );
  });
});

test("E-Hentai tag suggestions remember the 256 most recent lookups", async () => {
  resetRequests();
  routeTagSuggestions();
  const unpaced = { minGapMs: 0, maxConcurrent: 1 };
  resetEhentaiGate({ html: FAST_GATE, api: unpaced, image: FAST_GATE });
  try {
    await ehentaiProvider.suggest!("artist:boundoldest");
    for (let i = 0; i < 256; i++)
      await ehentaiProvider.suggest!(`artist:bound${i}`);
    resetRequests();

    await ehentaiProvider.suggest!("artist:bound0");
    assert.equal(tagSuggestRequests().length, 0, "256th most recent kept");
    await ehentaiProvider.suggest!("artist:boundoldest");
    assert.equal(tagSuggestRequests().length, 1, "257th most recent dropped");
  } finally {
    resetEhentaiGate({ html: FAST_GATE, api: FAST_GATE, image: FAST_GATE });
  }
});

test("an E-Hentai tag suggestion lookup that cannot get an API turn within its wait budget is skipped at once and takes no turn", async () => {
  resetRequests();
  routeTagSuggestions();
  await withBusyApiLane(1_000, async () => {
    const primedAt = Date.now();
    resetRequests();

    await assert.rejects(
      ehentaiProvider.suggest!("artist:overbudget", 10, undefined, undefined, {
        waitBudgetMs: 100,
      }),
      SuggestionsSkipped
    );
    const skippedAfter = Date.now() - primedAt;

    assert.ok(skippedAfter < 500, `skipped after ${skippedAfter}ms`);
    assert.equal(tagSuggestRequests().length, 0);

    // The skip neither took the next turn nor was remembered as "no tags".
    const answered = await ehentaiProvider.suggest!("artist:overbudget");
    const answeredAfter = Date.now() - primedAt;
    assert.deepEqual(
      answered.map((s) => s.filter),
      ['artist:"overbudget one$"']
    );
    assert.ok(answeredAfter < 1_700, `next turn after ${answeredAfter}ms`);
  });
});

test("a remembered E-Hentai tag suggestion is answered even when no API turn fits the wait budget", async () => {
  resetRequests();
  routeTagSuggestions();
  await ehentaiProvider.suggest!("artist:budgetcached");
  await withBusyApiLane(1_000, async () => {
    resetRequests();
    const cached = await ehentaiProvider.suggest!(
      "artist:budgetcached",
      10,
      undefined,
      undefined,
      { waitBudgetMs: 100 }
    );
    assert.deepEqual(
      cached.map((s) => s.filter),
      ['artist:"budgetcached one$"']
    );
    assert.equal(tagSuggestRequests().length, 0);
  });
});
