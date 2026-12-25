/**
 * The Better editions routes of the Doujin API: the finds a Better Edition
 * Search stored, dismissing and restoring them, the libraries ticked for a
 * search, and starting a search.
 */
import type { Job } from "../../contracts/replies.js";
import { Hono, type Context } from "hono";
import {
  BETTER_EDITION_FIND_VIEWS,
  BETTER_EDITION_FINDS_BATCH_LIMIT,
  BETTER_EDITION_FINDS_PAGE_DEFAULT,
  BETTER_EDITION_FINDS_PAGE_LIMIT,
  BETTER_EDITION_LIBRARY_LIMIT,
  readTickedLibraries,
  type BetterEditionFindRef,
} from "../../contracts/betterEditionSearch.js";
import { isDoujinSource } from "../../contracts/doujin.js";
import { hasFields, isOneOf } from "../../contracts/guards.js";
import { parseJobCommand } from "../../contracts/jobs.js";
import { publicCover } from "../../downloader/publicCovers.js";
import { jobQueue, type JobPayload } from "../../jobs/queue.js";
import { errMsg } from "../../lib/errors.js";
import { readJsonObject } from "../../lib/requestBody.js";
import {
  getTickedLibraries,
  setTickedLibraries,
} from "../../services/betterEditionLibraries.js";
import {
  countWaitingBetterEditionFinds,
  dismissBetterEditionFinds,
  listBetterEditionFindsPage,
  restoreBetterEditionFinds,
} from "../../services/betterEditionSearch.js";
import { connectedClient, resolveJobContext } from "./helpers.js";
import { revalidated, revisionTag } from "./revalidation.js";

export const api = new Hono();

api.get("/doujin/better-editions", async (c) => {
  const offset = Number(c.req.query("offset") ?? 0),
    limit = Number(c.req.query("limit") ?? BETTER_EDITION_FINDS_PAGE_DEFAULT);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > BETTER_EDITION_FINDS_PAGE_LIMIT
  )
    return c.json({ error: "Invalid page of finds." }, 400);
  const view = c.req.query("view") ?? "waiting";
  if (!isOneOf(BETTER_EDITION_FIND_VIEWS, view))
    return c.json(
      { error: "Unknown list of finds. Ask for waiting or dismissed." },
      400
    );
  const page = await listBetterEditionFindsPage({ view, offset, limit });
  // Bind the validator to this page, even if a write invalidated the cache
  // while its archive lookups were in flight.
  const tag = revisionTag("better-editions", view, offset, limit, page);
  return revalidated(
    c,
    () => tag,
    () => ({ ...page, items: page.items.map(publicCover) })
  );
});

/** How many finds are waiting, for Home: the total of the waiting list. */
api.get("/doujin/better-editions/count", async (c) => {
  const count = await countWaitingBetterEditionFinds();
  const tag = revisionTag("better-editions-count", count);
  return revalidated(
    c,
    () => tag,
    () => ({ count })
  );
});

/** The finds a dismiss or restore request names, or null when it names them wrongly. */
async function namedFinds(c: Context): Promise<BetterEditionFindRef[] | null> {
  const body = await readJsonObject(c);
  if (!body || Object.keys(body).some((key) => key !== "items")) return null;
  const items: unknown[] = Array.isArray(body.items) ? body.items : [];
  const finds = items.filter(
    (item): item is BetterEditionFindRef =>
      hasFields(item, { source: "string", galleryId: "string" }) &&
      isDoujinSource(item.source) &&
      !!item.galleryId.trim()
  );
  return items.length >= 1 &&
    items.length <= BETTER_EDITION_FINDS_BATCH_LIMIT &&
    finds.length === items.length
    ? finds
    : null;
}

const badFinds = (c: Context) =>
  c.json(
    {
      error: `Provide 1–${BETTER_EDITION_FINDS_BATCH_LIMIT} finds, each with its Doujin Provider and gallery ID.`,
    },
    400
  );
const noSuchFind = (c: Context) =>
  c.json({ error: "Find not found. Refresh the list and try again." }, 404);

/** Dismiss finds: they leave the waiting list and are listed as dismissed. */
api.post("/doujin/better-editions/dismiss", async (c) => {
  const finds = await namedFinds(c);
  if (!finds) return badFinds(c);
  if (!dismissBetterEditionFinds(finds)) return noSuchFind(c);
  return c.json({ ok: true });
});

/** Restore dismissed finds to the waiting list. */
api.post("/doujin/better-editions/restore", async (c) => {
  const finds = await namedFinds(c);
  if (!finds) return badFinds(c);
  if (!restoreBetterEditionFinds(finds)) return noSuchFind(c);
  return c.json({ ok: true });
});

/** The queued or running Better Edition Search, else the latest one, else null. */
api.get("/doujin/better-editions/search", (c) =>
  c.json<Job | null>(
    jobQueue.activeByTypes(["find-better-editions"])[0] ??
      jobQueue.latest("find-better-editions")
  )
);

/**
 * Start a Better Edition Search. The body is the Task's command. The queue
 * refuses a second search while one is queued or running; its reason is the
 * reply (409, through the API's error handler).
 */
api.post("/doujin/better-editions/search", async (c) => {
  let command;
  try {
    command = parseJobCommand("find-better-editions", await readJsonObject(c));
  } catch (error) {
    return c.json({ error: errMsg(error) }, 400);
  }
  if (!connectedClient())
    return c.json(
      { error: "Connect Kavita before searching for better editions." },
      503
    );
  const payload: JobPayload = command.payload;
  payload.context = await resolveJobContext(payload);
  const id = jobQueue.enqueueCommand(command, {
    context: payload.context,
    contextPendingSeriesIds: payload.contextPendingSeriesIds,
  });
  return c.json({ id }, 202);
});

/** The Kavita libraries ticked for a search, on the current Kavita server. */
api.get("/doujin/better-editions/libraries", (c) =>
  c.json(getTickedLibraries())
);

/** Replace the ticked libraries. The reply is what was saved. */
api.put("/doujin/better-editions/libraries", async (c) => {
  const ticked = readTickedLibraries(await readJsonObject(c));
  if (!ticked)
    return c.json(
      {
        error: `libraryIds must be a list of up to ${BETTER_EDITION_LIBRARY_LIMIT} Kavita library IDs.`,
      },
      400
    );
  return c.json(setTickedLibraries(ticked));
});
