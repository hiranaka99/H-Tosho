/**
 * The Better editions routes of the Doujin API: the finds a Better Edition
 * Search stored, the libraries ticked for a search, and starting a search.
 */
import { Hono } from "hono";
import { readTickedLibraries } from "../../contracts/betterEditionSearch.js";
import { parseJobCommand } from "../../contracts/jobs.js";
import { publicCover } from "../../downloader/publicCovers.js";
import { jobQueue, type JobPayload } from "../../jobs/queue.js";
import { errMsg } from "../../lib/errors.js";
import { readJsonObject } from "../../lib/requestBody.js";
import {
  getTickedLibraries,
  setTickedLibraries,
} from "../../services/betterEditionLibraries.js";
import { listBetterEditionFindsPage } from "../../services/betterEditionSearch.js";
import { connectedClient, resolveJobContext } from "./helpers.js";

export const api = new Hono();

api.get("/doujin/better-editions", (c) => {
  const offset = Number(c.req.query("offset") ?? 0),
    limit = Number(c.req.query("limit") ?? 25);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    return c.json({ error: "Invalid page of finds." }, 400);
  const page = listBetterEditionFindsPage({ offset, limit });
  return c.json({ ...page, items: page.items.map(publicCover) });
});

/** The queued or running Better Edition Search, else the latest one, else null. */
api.get("/doujin/better-editions/search", (c) =>
  c.json(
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
      { error: "libraryIds must be a list of up to 200 Kavita library IDs." },
      400
    );
  return c.json(setTickedLibraries(ticked));
});
