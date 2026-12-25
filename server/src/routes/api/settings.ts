import type {
  DownloaderSettings,
  LibraryPathMappingsReply,
  ProviderInfo,
  SaveDownloaderSettingsReply,
  SaveNotificationsReply,
  SaveProviderReply,
  Settings,
  TestEhentaiAccountReply,
  TestNotificationsReply,
  TestProviderReply,
} from "../../contracts/replies.js";
import { Hono } from "hono";
import { getProvider } from "../../providers/registry.js";
import {
  getNotificationSettings,
  getPollIntervalHours,
  getProviderPriorities,
  getWatchedSearchIntervalMinutes,
  parseNotificationSettings,
  getProviderSettings,
  setNotificationSettings,
  setPollIntervalHours,
  setProviderPriorities,
  setWatchedSearchIntervalMinutes,
  setProviderSetting,
  getDownloaderSettings,
  parseDownloaderSettings,
  setDownloaderSettings,
  getMatchRefreshIntervalDays,
  setMatchRefreshIntervalDays,
  getSendUsageData,
  setSendUsageData,
  markUsageNoticeShown,
  dismissUsageNotice,
  setDoujinFeatures,
  getTitleLanguage,
  setTitleLanguage,
  MAX_MATCH_REFRESH_INTERVAL_DAYS,
  NotificationSettingsConflict,
  type ProviderSetting,
} from "../../services/settings.js";
import { testNotification } from "../../notify/dispatcher.js";
import {
  getEhentaiAccountView,
  getStoredSession,
  removeEhentaiAccount,
  recordAccess,
  saveEhentaiAccount,
  EhentaiAccountConflict,
  EhentaiAccountCryptoError,
  EhentaiAccountError,
} from "../../services/ehentaiAccount.js";
import {
  parseEhentaiSession,
  parseEhentaiSite,
  type EhentaiSessionInput,
} from "../../contracts/ehentai.js";
import {
  testEhentaiAccess,
  EhentaiUpstreamError,
} from "../../downloader/ehentaiClient.js";
import { RequestAbortedError } from "../../downloader/ehentaiGate.js";
import {
  forgetUsageInstall,
  showUsageNotice,
} from "../../services/usageReport.js";

import { errMsg } from "../../lib/errors.js";
import { CREDENTIAL_FIELDS } from "./helpers.js";
import {
  isTitleLanguage,
  TITLE_LANGUAGES,
} from "../../contracts/titleLanguage.js";
import {
  isNonNegativeInteger,
  isRecord,
  isStringArray,
  isStringRecord,
} from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";

/** Map account-service errors to a status + sanitized message. Conflict is
 *  409, input errors 400, and a corrupt key/ciphertext 409 (the client must
 *  reload; silently resetting would destroy the only stored envelope). */
function accountErrorStatus(error: unknown): 400 | 409 {
  return error instanceof EhentaiAccountError &&
    !(error instanceof EhentaiAccountConflict)
    ? 400
    : 409;
}
function accountErrorMessage(error: unknown): string {
  if (error instanceof EhentaiAccountError) return error.message;
  if (error instanceof EhentaiAccountCryptoError) return error.message;
  return "The E-Hentai account could not be updated. Try again.";
}
export const api = new Hono();
/** One Metadata Provider as the Settings page shows it. */
function providerView(id: string, s: ProviderSetting): ProviderInfo {
  const p = getProvider(id);
  return {
    id,
    name: p?.name ?? id,
    color: p?.color ?? "#888888",
    helpUrl: p?.helpUrl ?? null,
    supportedTypes: p?.supportedTypes ?? [],
    requiresCredentials: p?.requiresCredentials ?? false,
    providesFields: p?.providesFields ?? [],
    credentialFields: CREDENTIAL_FIELDS[id] ?? [],
    enabled: s.enabled,
    hasCredentials: Object.values(s.credentials).some((v) => v && v.length > 0),
    credentials: s.credentials,
  };
}

api.get("/providers", (c) => {
  const settings = getProviderSettings();
  return c.json(Object.entries(settings).map(([id, s]) => providerView(id, s)));
});

api.put("/providers/:id", async (c) => {
  const id = c.req.param("id");
  if (!getProvider(id)) return c.json({ error: "Unknown provider" }, 404);
  const body = await readJsonObject(c);
  if (!body)
    return c.json({ error: "Provide enabled and/or credentials" }, 400);
  const { enabled, credentials } = body;
  if (enabled !== undefined && typeof enabled !== "boolean")
    return c.json({ error: "enabled must be true or false" }, 400);
  if (credentials !== undefined && !isStringRecord(credentials)) {
    return c.json(
      { error: "credentials must map field names to strings" },
      400
    );
  }
  setProviderSetting(id, { enabled, credentials });
  // The saved entry lets the client update its providers list without a refetch.
  return c.json<SaveProviderReply>({
    ok: true,
    provider: providerView(id, getProviderSettings()[id]),
  });
});

api.post("/providers/:id/test", async (c) => {
  const id = c.req.param("id");
  const p = getProvider(id);
  if (!p) return c.json({ error: "Unknown provider" }, 404);
  const s = getProviderSettings()[id];
  try {
    p.setCredentials(s.credentials);
    await p.testConnection();
    return c.json({ ok: true });
  } catch (e) {
    return c.json<TestProviderReply>({ ok: false, error: errMsg(e) });
  }
});

api.get("/settings", (c) => {
  return c.json<Settings>({
    priorities: getProviderPriorities(),
    notifications: getNotificationSettings(),
    pollIntervalHours: getPollIntervalHours(),
    matchRefreshIntervalDays: getMatchRefreshIntervalDays(),
    watchedSearchIntervalMinutes: getWatchedSearchIntervalMinutes(),
    titleLanguage: getTitleLanguage(),
    sendUsageData: getSendUsageData(),
    showUsageNotice: showUsageNotice(),
  });
});

api.put("/settings/usage-notice", async (c) => {
  const action = (await readJsonObject(c))?.action;
  if (action === "shown") {
    if (showUsageNotice()) markUsageNoticeShown();
  } else if (action === "dismiss") dismissUsageNotice();
  else return c.json({ error: "Unknown notice action" }, 400);
  return c.json({ ok: true });
});

api.put("/settings/usage-data", async (c) => {
  const enabled = (await readJsonObject(c))?.enabled;
  if (typeof enabled !== "boolean")
    return c.json({ error: "enabled must be true or false" }, 400);
  setSendUsageData(enabled);
  // Turning reports off deletes the install's ID now, not at the next check.
  if (!enabled) forgetUsageInstall("turned off in Settings");
  return c.json({ ok: true, sendUsageData: enabled });
});

/** The answer to the first-run question, and the switch in Settings. */
api.put("/settings/doujin-features", async (c) => {
  const enabled = (await readJsonObject(c))?.enabled;
  if (typeof enabled !== "boolean")
    return c.json({ error: "enabled must be true or false" }, 400);
  return c.json({ ok: true, doujinFeatures: setDoujinFeatures(enabled) });
});

api.put("/settings/title-language", async (c) => {
  const titleLanguage = (await readJsonObject(c))?.titleLanguage;
  if (!isTitleLanguage(titleLanguage))
    return c.json(
      { error: `titleLanguage must be one of ${TITLE_LANGUAGES.join(", ")}` },
      400
    );
  setTitleLanguage(titleLanguage);
  return c.json({ ok: true });
});

api.put("/settings/priorities", async (c) => {
  const priorities = (await readJsonObject(c))?.priorities;
  if (
    !isStringArray(priorities) ||
    priorities.some((id) => !getProvider(id)) ||
    new Set(priorities).size !== priorities.length
  ) {
    return c.json(
      { error: "priorities must contain unique known providers" },
      400
    );
  }
  setProviderPriorities(priorities);
  return c.json({ ok: true });
});

api.put("/settings/notifications", async (c) => {
  const body = await readJsonObject(c);
  const parsed = parseNotificationSettings(body?.notifications);
  const expectedRevision = body?.expectedRevision;
  if (
    !parsed ||
    !isNonNegativeInteger(expectedRevision) ||
    Object.keys(body ?? {}).some(
      (key) => !["notifications", "expectedRevision"].includes(key)
    )
  )
    return c.json(
      { error: "Provide notification settings and expectedRevision." },
      400
    );
  try {
    return c.json<SaveNotificationsReply>({
      ok: true,
      notifications: setNotificationSettings(parsed, expectedRevision),
    });
  } catch (error) {
    if (error instanceof NotificationSettingsConflict)
      return c.json({ error: error.message }, 409);
    throw error;
  }
});

api.put("/settings/notifications/test", async (c) => {
  const body = await readJsonObject(c);
  const settings = parseNotificationSettings(body?.notifications);
  if (!settings) return c.json({ error: "Invalid notification settings" }, 400);
  return c.json<TestNotificationsReply>(await testNotification(settings));
});

api.put("/settings/poll-interval", async (c) => {
  const body = await readJsonObject(c);
  // A malformed body must not silently disable scanning (Number(undefined) || 0).
  const hours =
    typeof body?.hours === "number"
      ? body.hours
      : typeof body?.hours === "string" && body.hours.trim()
        ? Number(body.hours)
        : NaN;
  if (!Number.isFinite(hours) || hours < 0)
    return c.json({ error: "hours must be a non-negative number" }, 400);
  setPollIntervalHours(hours);
  return c.json({ ok: true });
});

api.put("/settings/match-refresh-interval", async (c) => {
  const body = await readJsonObject(c);
  const days =
    typeof body?.days === "number"
      ? body.days
      : typeof body?.days === "string" && body.days.trim()
        ? Number(body.days)
        : NaN;
  if (
    !Number.isInteger(days) ||
    days < 0 ||
    days > MAX_MATCH_REFRESH_INTERVAL_DAYS
  )
    return c.json(
      {
        error: `days must be a whole number from 0 to ${MAX_MATCH_REFRESH_INTERVAL_DAYS}`,
      },
      400
    );
  setMatchRefreshIntervalDays(days);
  return c.json({ ok: true });
});

api.put("/settings/watched-search-interval", async (c) => {
  const body = await readJsonObject(c);
  const minutes =
    typeof body?.minutes === "number"
      ? body.minutes
      : typeof body?.minutes === "string" && body.minutes.trim()
        ? Number(body.minutes)
        : NaN;
  if (!Number.isFinite(minutes) || minutes < 0)
    return c.json({ error: "minutes must be a non-negative number" }, 400);
  setWatchedSearchIntervalMinutes(minutes);
  return c.json({ ok: true });
});

// ---------------- Doujinshi downloader ----------------

api.get("/settings/downloader", (c) =>
  c.json<DownloaderSettings>(getDownloaderSettings())
);

api.put("/settings/downloader", async (c) => {
  const raw: unknown = await c.req.json<unknown>().catch(() => null);
  const body = isRecord(raw) ? raw : null;
  // Older clients omit mappings; preserve saved library access in that case.
  const settings = parseDownloaderSettings(
    body
      ? {
          ...body,
          libraryPathMappings:
            body.libraryPathMappings === undefined
              ? getDownloaderSettings().libraryPathMappings
              : body.libraryPathMappings,
        }
      : raw
  );
  if (!settings) {
    return c.json({ error: "Invalid downloader settings" }, 400);
  }
  setDownloaderSettings(settings);
  return c.json<SaveDownloaderSettingsReply>({ ok: true, settings });
});

api.get("/settings/library-path-mappings", (c) =>
  c.json<LibraryPathMappingsReply>({
    libraryPathMappings: getDownloaderSettings().libraryPathMappings ?? [],
  })
);

/** Update library mounts without replacing unrelated downloader settings. */
api.put("/settings/library-path-mappings", async (c) => {
  const body = await readJsonObject(c);
  if (!Array.isArray(body?.libraryPathMappings)) {
    return c.json({ error: "Invalid library folder mappings" }, 400);
  }
  const settings = parseDownloaderSettings({
    ...getDownloaderSettings(),
    libraryPathMappings: body.libraryPathMappings,
  });
  if (!settings)
    return c.json({ error: "Invalid library folder mappings" }, 400);
  setDownloaderSettings(settings);
  return c.json<LibraryPathMappingsReply>({
    libraryPathMappings: settings.libraryPathMappings ?? [],
  });
});

// ---------------- E-Hentai / ExHentai account ----------------
//
// The account session is stored encrypted in its own record (never in the
// downloader settings JSON) and is write-only: GETs expose flags, access
// evidence, and timestamps, never cookie values. All account responses are
// no-store so credentials and access evidence are not cached.

const EHENTAI_RESPONSE_HEADERS = { "Cache-Control": "private, no-store" };

api.get("/settings/ehentai", (c) => {
  try {
    return c.json(getEhentaiAccountView(), 200, EHENTAI_RESPONSE_HEADERS);
  } catch (error) {
    return c.json(
      { error: accountErrorMessage(error) },
      409,
      EHENTAI_RESPONSE_HEADERS
    );
  }
});

api.put("/settings/ehentai", async (c) => {
  const body = await readJsonObject(c);
  if (!body)
    return c.json(
      { error: "Invalid request body" },
      400,
      EHENTAI_RESPONSE_HEADERS
    );
  const unknownKeys = Object.keys(body).some(
    (key) => !["site", "session", "expectedRevision"].includes(key)
  );
  if (unknownKeys)
    return c.json(
      { error: "Unsupported E-Hentai account fields" },
      400,
      EHENTAI_RESPONSE_HEADERS
    );
  const parsedSession = parseEhentaiSession(body.session);
  if (parsedSession.error)
    return c.json(
      { error: parsedSession.error },
      400,
      EHENTAI_RESPONSE_HEADERS
    );
  const parsedSite = parseEhentaiSite(body.site, getEhentaiAccountView().site);
  if (parsedSite.error !== undefined)
    return c.json({ error: parsedSite.error }, 400, EHENTAI_RESPONSE_HEADERS);
  try {
    const view = saveEhentaiAccount({
      site: parsedSite.site,
      session: parsedSession.session,
      expectedRevision: body.expectedRevision,
    });
    return c.json(view, 200, EHENTAI_RESPONSE_HEADERS);
  } catch (error) {
    return c.json(
      { error: accountErrorMessage(error) },
      accountErrorStatus(error),
      EHENTAI_RESPONSE_HEADERS
    );
  }
});

api.post("/settings/ehentai/test", async (c) => {
  const body = await readJsonObject(c);
  if (!body || (body.mode !== "saved" && body.mode !== "draft")) {
    return c.json(
      { error: 'mode must be "saved" or "draft"' },
      400,
      EHENTAI_RESPONSE_HEADERS
    );
  }
  let session: EhentaiSessionInput | null;
  if (body.mode === "draft") {
    const parsed = parseEhentaiSession(body.session);
    if (parsed.error || !parsed.session)
      return c.json(
        {
          error:
            parsed.error ?? "A complete session is required to test a draft",
        },
        400,
        EHENTAI_RESPONSE_HEADERS
      );
    session = parsed.session;
  } else {
    try {
      session = getStoredSession();
    } catch (error) {
      return c.json(
        { error: accountErrorMessage(error) },
        409,
        EHENTAI_RESPONSE_HEADERS
      );
    }
    if (!session)
      return c.json(
        {
          error: "No saved E-Hentai account. Save one first, or test a draft.",
        },
        400,
        EHENTAI_RESPONSE_HEADERS
      );
  }
  const controller = new AbortController();
  c.req.raw.signal.addEventListener("abort", () => controller.abort(), {
    once: true,
  });
  try {
    const result = await testEhentaiAccess(session, {
      signal: controller.signal,
    });
    // Public, timestamped evidence (never the server-log detail). For the
    // SAVED account it is recorded, and the response is exactly what the
    // account view now reports, so clients can apply it without a refetch.
    // A draft test must not alter the saved account's state (nor save it).
    const siteAccess = (evidence: typeof result.eHentai) => ({
      state: evidence.state,
      testedAt: result.testedAt,
      ...(evidence.message === undefined ? {} : { message: evidence.message }),
    });
    const access = {
      eHentai: siteAccess(result.eHentai),
      exHentai: siteAccess(result.exHentai),
    };
    if (body.mode === "saved") recordAccess(access);
    return c.json<TestEhentaiAccountReply>(
      {
        ...access,
        testedAt: result.testedAt,
        saved: body.mode === "saved",
      },
      200,
      EHENTAI_RESPONSE_HEADERS
    );
  } catch (error) {
    if (error instanceof RequestAbortedError)
      return c.json(
        { error: "Request cancelled" },
        400,
        EHENTAI_RESPONSE_HEADERS
      );
    if (error instanceof EhentaiUpstreamError)
      return c.json(
        { error: error.message, kind: error.kind },
        502,
        EHENTAI_RESPONSE_HEADERS
      );
    return c.json({ error: errMsg(error) }, 502, EHENTAI_RESPONSE_HEADERS);
  }
});

api.delete("/settings/ehentai", async (c) => {
  const body = await readJsonObject(c);
  try {
    const view = removeEhentaiAccount(body?.expectedRevision ?? 0);
    return c.json(view, 200, EHENTAI_RESPONSE_HEADERS);
  } catch (error) {
    return c.json(
      { error: accountErrorMessage(error) },
      accountErrorStatus(error),
      EHENTAI_RESPONSE_HEADERS
    );
  }
});
