import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import {
  followBand,
  parseUsageReport,
  sizeBand,
  USAGE_REPORT_FIELDS,
  type UsageReport,
} from "../src/contracts/usageReport.js";
import { readJson, sendJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";

delete process.env.DO_NOT_TRACK;
const { closeDb, initDb, getDb, schema } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
const settings = await import("../src/services/settings.js");
const { saveEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { kavitaConnectionKey } = await import("../src/kavita/connectionKey.js");
const {
  buildUsageReport,
  reportUsage,
  usageReportsOff,
  USAGE_REPORT_FILE,
  USAGE_REPORT_URL,
} = await import("../src/services/usageReport.js");
type RunningFacts = import("../src/services/usageReport.js").RunningFacts;
const { api } = await import("../src/routes/api.js");

initDb();

const ENDPOINT = "https://usage.test/v1/h-tosho/reports";
const INSTALL_ID = "0b5f8e8a-3c1d-4e2f-9a6b-7c8d9e0f1a2b";
const facts: RunningFacts = {
  version: "4.7.0",
  install_mode: "docker",
  image_version: "4.6.0",
  arch: "x64",
  platform: "linux",
  node_major: 26,
};

/** A `fetch` that answers every request with `status` and keeps what it was sent. */
function recordingFetch(status = 204) {
  const reports: UsageReport[] = [];
  const requests: { url: string; init: RequestInit }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init = {}) => {
    requests.push({
      url: input instanceof Request ? input.url : input.toString(),
      init,
    });
    reports.push(JSON.parse(String(init.body)) as UsageReport);
    return new Response(null, { status });
  };
  return { fetch, reports, requests };
}

const storedState = () =>
  JSON.parse(fs.readFileSync(USAGE_REPORT_FILE, "utf8")) as {
    install_id: string;
    last_report: number | null;
  };

const NOW = Date.UTC(2026, 11, 14, 12);
const hours = (count: number) => count * 60 * 60 * 1000;
/** A check at `NOW` against the test endpoint, with no environment. */
const send = (options: Parameters<typeof reportUsage>[0] = {}) =>
  reportUsage({ endpoint: ENDPOINT, env: {}, facts, now: NOW, ...options });
const unreachable: typeof globalThis.fetch = async () => {
  throw new Error("getaddrinfo ENOTFOUND usage.hiranet.de");
};

/** The setting as `GET /settings` reports it. */
async function sendsUnderSetting(): Promise<boolean> {
  const body = (await (await api.request("/settings")).json()) as {
    sendUsageData: boolean;
  };
  return body.sendUsageData;
}

const putUsageData = (body: unknown) =>
  sendJson(api, "PUT", "/settings/usage-data", body);

describe("the usage report", () => {
  test("of a new install sets out the defaults, with reports on", async () => {
    assert.equal(settings.getSendUsageData(), true);
    assert.equal(await sendsUnderSetting(), true);
    const report = buildUsageReport(INSTALL_ID, facts, {});
    assert.deepEqual(parseUsageReport(report), report);
    assert.deepEqual(report, {
      schema: 1,
      install_id: INSTALL_ID,
      version: "4.7.0",
      install_mode: "docker",
      image_version: "4.6.0",
      arch: "x64",
      platform: "linux",
      node_major: 26,
      kavita: false,
      anilist: true,
      mangadex: true,
      myanimelist: false,
      matched_series: "0",
      auto_scan: true,
      match_refresh: true,
      library_path_mappings: 0,
      download_folder: false,
      download_format: "cbz",
      downloaded_galleries: "0",
      hitomi: false,
      nhentai: false,
      ehentai: false,
      ehentai_account: "none",
      nhentai_api_key: false,
      followed_searches: "0",
      better_edition_search: false,
      protected_fields: false,
      discord: false,
      cover_history: false,
      update_checks: true,
    });
  });

  test("names the features in use and nothing that identifies the install", () => {
    const kavitaUrl = "http://kavita.private-host.lan:5000";
    settings.setKavitaConnection({
      baseUrl: kavitaUrl,
      apiKey: "kavita-secret-key",
    });
    settings.setProviderSetting("mangadex", { enabled: false });
    settings.setProviderSetting("myanimelist", {
      enabled: true,
      credentials: { clientId: "mal-secret-client" },
    });
    settings.setDownloaderSettings({
      ...settings.DEFAULT_DOWNLOADER,
      downloadDirectory: "/srv/private-host/downloads",
      libraryPathMappings: [
        { kavitaPath: "/media/Secret Manga", localPath: "/mnt/private-host" },
      ],
      format: "folder",
      nhentaiApiKey: "nhentai-secret-key",
      hitomiBannedTags: ["secret-banned-tag"],
    });
    settings.setNotificationSettings({
      discord: {
        enabled: true,
        webhookUrl: "https://discord.com/api/webhooks/1/secret-token",
      },
    });
    saveEhentaiAccount({
      site: "exhentai",
      session: {
        ipb_member_id: "77031234",
        ipb_pass_hash: "0a1b2c3d4e5f6071",
        igneous: "deadbeefcafe",
      },
      expectedRevision: getAccountRevision(),
    });
    const db = getDb();
    db.insert(schema.seriesMatches)
      .values(
        Array.from({ length: 60 }, (_, index) => ({
          kavitaSeriesId: index + 1,
          status: "matched",
          providerId: "anilist",
          providerSeriesId: String(9000 + index),
          metadataJson: JSON.stringify({ title: "Secret Series" }),
        }))
      )
      .run();
    db.insert(schema.seriesMatches)
      .values({ kavitaSeriesId: 999, status: "unmatched" })
      .run();
    db.insert(schema.downloadQueue)
      .values([
        {
          source: "hitomi",
          galleryId: "1234567",
          title: "Secret Gallery Title",
          status: "completed",
          outputPath: "/srv/private-host/downloads/Secret Gallery Title.cbz",
        },
        { source: "hitomi", galleryId: "7654321", status: "failed" },
      ])
      .run();
    db.insert(schema.watchedSearches)
      .values({
        source: "nhentai",
        query: "artist:secret-artist",
        displayName: "Secret Artist",
      })
      .run();
    db.insert(schema.seriesFieldPolicies)
      .values({
        connectionKey: kavitaConnectionKey(kavitaUrl),
        seriesId: 1,
        lockedFieldsJson: JSON.stringify(["summary"]),
        updatedAt: new Date().toISOString(),
      })
      .run();

    const report = buildUsageReport(INSTALL_ID, facts, {
      HTOSHO_UPDATE_CHECK_DISABLED: "1",
    });
    assert.deepEqual(parseUsageReport(report), report, "The Worker accepts it");
    assert.equal(report.kavita, true);
    assert.equal(report.mangadex, false);
    assert.equal(report.myanimelist, true);
    assert.equal(report.matched_series, "50-199");
    assert.equal(report.library_path_mappings, 1);
    assert.equal(report.download_folder, true);
    assert.equal(report.download_format, "folder");
    assert.equal(report.downloaded_galleries, "1-49");
    assert.deepEqual(
      [report.hitomi, report.nhentai, report.ehentai],
      [true, true, false]
    );
    assert.equal(report.ehentai_account, "exhentai");
    assert.equal(report.nhentai_api_key, true);
    assert.equal(report.followed_searches, "1-9");
    assert.equal(report.protected_fields, true);
    assert.equal(report.discord, true);
    assert.equal(report.update_checks, false);

    const sent = JSON.stringify(report).toLowerCase();
    for (const secret of [
      "private-host",
      "secret",
      "kavita.",
      "discord.com",
      "77031234",
      "0a1b2c3d",
      "deadbeef",
      "artist:",
      "/srv",
      "/mnt",
      "/media",
      "1234567",
      "9000",
    ])
      assert.ok(!sent.includes(secret), `The report leaves out "${secret}"`);
  });

  test("puts counts in bands and unknown platforms under other", () => {
    assert.deepEqual(
      [0, 1, 49, 50, 199, 200, 499, 500, 999, 1000, 25_000].map(sizeBand),
      [
        "0",
        "1-49",
        "1-49",
        "50-199",
        "50-199",
        "200-499",
        "200-499",
        "500-999",
        "500-999",
        "1000+",
        "1000+",
      ]
    );
    assert.deepEqual([0, 1, 9, 10, 49, 50, 199, 200, 5000].map(followBand), [
      "0",
      "1-9",
      "1-9",
      "10-49",
      "10-49",
      "50-199",
      "50-199",
      "200+",
      "200+",
    ]);
    const report = buildUsageReport(
      INSTALL_ID,
      {
        ...facts,
        install_mode: "git",
        image_version: null,
        arch: "riscv64",
        platform: "freebsd",
      },
      {}
    );
    assert.equal(report.arch, "other");
    assert.equal(report.platform, "other");
    assert.equal(report.image_version, "none");
    assert.ok(parseUsageReport(report));
  });

  test("is refused with a missing, extra or invalid field", () => {
    const report = buildUsageReport(INSTALL_ID, facts, {});
    const { discord: _dropped, ...missing } = report;
    const withProto = JSON.parse(
      JSON.stringify(report).replace("{", '{"__proto__":{"admin":true},')
    ) as unknown;
    for (const value of [
      missing,
      { ...report, hostname: "nas" },
      withProto,
      { ...report, install_id: "not-a-uuid" },
      { ...report, install_id: INSTALL_ID.toUpperCase() },
      { ...report, version: "4.7" },
      { ...report, version: "4.7.0 (kavita.private-host.lan)" },
      { ...report, image_version: "latest" },
      { ...report, install_mode: "kubernetes" },
      { ...report, library_path_mappings: 11 },
      { ...report, library_path_mappings: 1.5 },
      { ...report, library_path_mappings: -1 },
      { ...report, matched_series: "60" },
      { ...report, followed_searches: "1-49" },
      { ...report, download_format: "zip" },
      { ...report, ehentai_account: "77031234" },
      { ...report, kavita: "yes" },
      { ...report, node_major: 26.5 },
      { ...report, schema: 2 },
      [report],
      "report",
      null,
    ])
      assert.equal(parseUsageReport(value), null, JSON.stringify(value));
    assert.equal(USAGE_REPORT_FIELDS.length, Object.keys(report).length);
  });

  test("is off when the setting, DO_NOT_TRACK or a missing endpoint says so", () => {
    assert.equal(usageReportsOff(true, {}), null);
    assert.match(String(usageReportsOff(false, {})), /turned off/);
    for (const value of ["1", "true", "yes", " 1 "])
      assert.match(
        String(usageReportsOff(true, { DO_NOT_TRACK: value })),
        /DO_NOT_TRACK/
      );
    for (const value of ["0", "false", "FALSE", ""])
      assert.equal(usageReportsOff(true, { DO_NOT_TRACK: value }), null);
    assert.equal(
      USAGE_REPORT_URL,
      "https://usage.hiranet.de/v1/h-tosho/reports"
    );
  });
});

describe("sending usage reports", () => {
  beforeEach(() => {
    fs.rmSync(USAGE_REPORT_FILE, { force: true });
    settings.setSendUsageData(true);
    settings.markUsageNoticeShown();
  });

  test("sends once a day under one random ID", async (t) => {
    t.mock.method(console, "log", () => {});
    const { fetch, reports, requests } = recordingFetch();
    assert.equal(await send({ fetch }), "sent");
    const { install_id: installId, last_report: lastReport } = storedState();
    assert.equal(lastReport, NOW);
    assert.equal(reports[0].install_id, installId);
    assert.ok(parseUsageReport(reports[0]));
    const { url, init } = requests[0];
    assert.equal(url, ENDPOINT);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("content-type"), "application/json");
    assert.equal(headers.get("user-agent"), "H-Tosho/4.7.0");
    if (process.platform !== "win32")
      assert.equal(fs.statSync(USAGE_REPORT_FILE).mode & 0o777, 0o600);

    assert.equal(await send({ fetch, now: NOW + hours(23) }), "not_due");
    assert.equal(await send({ fetch, now: NOW + hours(24) }), "sent");
    assert.equal(reports.length, 2);
    assert.equal(reports[1].install_id, installId, "The ID is kept");
  });

  test("tries again on the next check when a report is not accepted, and logs the failure once", async (t) => {
    const logged = t.mock.method(console, "log", () => {});
    const lines = () =>
      logged.mock.calls.map((call) => String(call.arguments[0]));
    // An app the Worker does not know yet answers 404.
    assert.equal(await send(recordingFetch(404)), "failed");
    assert.equal(
      await send({ fetch: unreachable, now: NOW + hours(1) }),
      "failed"
    );
    assert.equal(storedState().last_report, null, "A failure records nothing");
    assert.deepEqual(lines(), [
      "[h-tosho] Anonymous usage report not sent: HTTP 404",
    ]);
    const { fetch, reports } = recordingFetch();
    assert.equal(await send({ fetch, now: NOW + hours(2) }), "sent");
    assert.equal(reports.length, 1);
    assert.match(lines()[1], /Sent the anonymous usage report/);
    assert.equal(
      await send({ ...recordingFetch(500), now: NOW + hours(30) }),
      "failed"
    );
    assert.equal(lines().length, 3, "A new failure after a success is logged");
  });

  test("turned off, sends nothing and deletes the ID; turned on again, uses a new one", async (t) => {
    t.mock.method(console, "log", () => {});
    const { fetch, reports } = recordingFetch();
    await send({ fetch });
    const first = storedState().install_id;

    settings.setSendUsageData(false);
    assert.equal(await send({ fetch, now: NOW + hours(48) }), "off");
    assert.equal(fs.existsSync(USAGE_REPORT_FILE), false);

    settings.setSendUsageData(true);
    assert.equal(
      await send({ fetch, env: { DO_NOT_TRACK: "1" }, now: NOW + hours(48) }),
      "off"
    );
    assert.equal(fs.existsSync(USAGE_REPORT_FILE), false, "No ID is made");
    assert.equal(reports.length, 1);

    assert.equal(await send({ fetch, now: NOW + hours(48) }), "sent");
    assert.notEqual(storedState().install_id, first);
  });

  test("never throws, even when the data directory cannot be written", async (t) => {
    t.mock.method(console, "log", () => {});
    fs.mkdirSync(USAGE_REPORT_FILE);
    try {
      assert.equal(await send(recordingFetch()), "failed");
    } finally {
      fs.rmSync(USAGE_REPORT_FILE, { recursive: true, force: true });
    }
  });
});

describe("the Send anonymous usage data setting", () => {
  test("takes only a boolean, and turned off deletes the ID at once", async (t) => {
    settings.markUsageNoticeShown();
    t.mock.method(console, "log", () => {});
    for (const enabled of ["no", 0, null, undefined])
      assert.equal((await putUsageData({ enabled })).status, 400);
    assert.equal(
      (
        await api.request("/settings/usage-data", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: "{not json",
        })
      ).status,
      400
    );

    await send(recordingFetch());
    assert.equal(fs.existsSync(USAGE_REPORT_FILE), true);
    const off = await putUsageData({ enabled: false });
    assert.equal(off.status, 200);
    assert.deepEqual(await off.json(), { ok: true, sendUsageData: false });
    assert.equal(settings.getSendUsageData(), false);
    assert.equal(fs.existsSync(USAGE_REPORT_FILE), false);
    assert.equal(await sendsUnderSetting(), false);

    assert.equal((await putUsageData({ enabled: true })).status, 200);
    assert.equal(settings.getSendUsageData(), true);
    assert.equal(await sendsUnderSetting(), true);
  });
});

describe("the usage notice", () => {
  beforeEach(() => {
    closeDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  after(() => {
    initDb();
  });

  const account = { username: "reader", password: "example password" };
  async function signIn(action = "setup") {
    const app = asWebApp(createApp({ webDist: null }));
    const response = await sendJson(
      app,
      "POST",
      `/api/auth/${action}`,
      account
    );
    const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
    assert.ok(cookie);
    const headers = { cookie, "content-type": "application/json" };
    return {
      settings: async () =>
        readJson(await app.request("/api/settings", { headers })),
      put: (name: string, body: unknown) =>
        app.request(`/api/settings/${name}`, {
          method: "PUT",
          headers,
          body: JSON.stringify(body),
        }),
    };
  }

  test("a new install waits for Home to show the notice, even after setup and a restart", async () => {
    initDb();
    let reports = 0;
    const check = () =>
      reportUsage({
        fetch: async () => {
          reports++;
          return new Response(null, { status: 204 });
        },
      });
    await check();
    assert.equal(reports, 0);
    const owner = await signIn();
    assert.equal((await owner.settings()).showUsageNotice, true);
    closeDb();
    initDb();
    await check();
    assert.equal(reports, 0);
    assert.equal(fs.existsSync(USAGE_REPORT_FILE), false);
    assert.equal(
      (await owner.put("usage-notice", { action: "shown" })).status,
      200
    );
    assert.equal((await owner.settings()).showUsageNotice, true);
    await check();
    assert.equal(reports, 1);
  });

  test("dismissing on one device survives a late shown request and a restart without turning reports off", async () => {
    initDb();
    const first = await signIn();
    const second = await signIn("login");
    assert.equal(
      (await first.put("usage-notice", { action: "dismiss" })).status,
      200
    );
    await second.put("usage-notice", { action: "shown" });
    closeDb();
    initDb();
    const loaded = await second.settings();
    assert.equal(loaded.showUsageNotice, false);
    assert.equal(loaded.sendUsageData, true);
  });

  test("DO_NOT_TRACK suppresses the setup line and Home notice without counting either as shown", async () => {
    initDb();
    const app = asWebApp(createApp({ webDist: null }));
    const setup = async () => readJson(await app.request("/api/auth/status"));
    process.env.DO_NOT_TRACK = "1";
    try {
      assert.equal((await setup()).showUsageNotice, false);
      const owner = await signIn();
      assert.equal((await owner.settings()).showUsageNotice, false);
      await owner.put("usage-notice", { action: "shown" });
    } finally {
      delete process.env.DO_NOT_TRACK;
    }
    const owner = await signIn("login");
    assert.equal((await owner.settings()).showUsageNotice, true);
    assert.equal(
      await reportUsage({ fetch: async () => new Response() }),
      "not_due"
    );
  });

  test("turning reports off hides the notice for good, even when re-enabled on another device", async () => {
    initDb();
    const first = await signIn();
    const second = await signIn("login");
    assert.equal(
      (await first.put("usage-data", { enabled: false })).status,
      200
    );
    assert.equal((await second.settings()).showUsageNotice, false);
    assert.equal(
      (await second.put("usage-data", { enabled: true })).status,
      200
    );
    assert.equal((await first.settings()).showUsageNotice, false);
  });

  test("upgrading keeps reports running while Home still offers the notice", async () => {
    initDb();
    await signIn();
    closeDb();
    const old = new Database(path.join(dataDir, "htosho.db"));
    old.exec("DELETE FROM schema_migrations WHERE version >= 39");
    old.close();
    initDb();
    assert.equal(
      await reportUsage({
        fetch: async () => new Response(null, { status: 204 }),
      }),
      "sent"
    );
    const owner = await signIn("login");
    assert.equal((await owner.settings()).showUsageNotice, true);
  });
});
