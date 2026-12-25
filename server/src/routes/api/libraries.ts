import type { LibraryOverrideReply } from "../../contracts/replies.js";
import { Hono } from "hono";
import {
  getLibraryOverride,
  getProviderPriorities,
  setLibraryOverride,
} from "../../services/settings.js";

import { getDb } from "../../db/index.js";
import { errMsg } from "../../lib/errors.js";
import { getProvider } from "../../providers/registry.js";
import { recordLibraryBaseline } from "../../services/libraryBaselines.js";
import { currentMatchConnection } from "../../services/matchSuggestions.js";
import { connectedClient, intParam } from "./helpers.js";
import { isStringArray } from "../../contracts/guards.js";
import {
  isTitleLanguage,
  TITLE_LANGUAGES,
} from "../../contracts/titleLanguage.js";
import { isLibraryContentType } from "../../contracts/libraryContentType.js";
import { readJsonObject } from "../../lib/requestBody.js";
export const api = new Hono();
api.get("/libraries/:id/override", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid library id" }, 400);
  const ov = getLibraryOverride(id);
  return c.json<LibraryOverrideReply>(
    ov ?? {
      libraryId: id,
      priority: getProviderPriorities(),
      autoMatch: true,
      titleLanguage: null,
      contentType: "automatic",
    }
  );
});

api.put("/libraries/:id/override", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid library id" }, 400);
  // Partial merge: fields omitted from the body keep their current value, so a
  // client can flip a single option without snapshotting the rest.
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "Provide library settings" }, 400);
  const { priority, autoMatch, titleLanguage, contentType } = body;
  if (contentType !== undefined && !isLibraryContentType(contentType))
    return c.json(
      { error: "contentType must be automatic, manga or light-novel" },
      400
    );
  // Same rule as the global priority list: unique, known providers only.
  if (
    priority !== undefined &&
    (!isStringArray(priority) ||
      priority.some((p) => !getProvider(p)) ||
      new Set(priority).size !== priority.length)
  ) {
    return c.json(
      { error: "priority must contain unique known providers" },
      400
    );
  }
  if (autoMatch !== undefined && typeof autoMatch !== "boolean")
    return c.json({ error: "autoMatch must be true or false" }, 400);
  if (
    titleLanguage !== undefined &&
    titleLanguage !== null &&
    !isTitleLanguage(titleLanguage)
  ) {
    return c.json(
      {
        error: `titleLanguage must be null or one of ${TITLE_LANGUAGES.join(", ")}`,
      },
      400
    );
  }
  // Turning matching on takes a fresh baseline, so only series added from now
  // on are matched. Without one the switch stays off.
  let baseline: number[] | undefined;
  if (autoMatch && getLibraryOverride(id)?.autoMatch === false) {
    const client = connectedClient();
    if (!client)
      return c.json(
        { error: "Connect Kavita before turning on Auto-match new series." },
        503
      );
    const connection = currentMatchConnection();
    try {
      baseline = (await client.getSeries(id)).map((series) => series.id);
    } catch (error) {
      return c.json(
        {
          error: `Kavita could not list this library's existing series, so Auto-match new series stays off. ${errMsg(error)}`,
        },
        502
      );
    }
    if (currentMatchConnection() !== connection)
      return c.json({ error: "The Kavita server changed. Try again." }, 409);
  }
  getDb().transaction(() => {
    if (baseline) recordLibraryBaseline(id, baseline);
    setLibraryOverride({
      libraryId: id,
      priority,
      autoMatch: autoMatch ?? getLibraryOverride(id)?.autoMatch ?? true,
      titleLanguage,
      contentType,
    });
  });
  return c.json({ ok: true });
});

// ---------------- Watched searches ----------------
