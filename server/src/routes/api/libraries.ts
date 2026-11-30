import { Hono } from "hono";
import {
  getLibraryOverride,
  getProviderPriorities,
  setLibraryOverride,
} from "../../services/settings.js";

import { getProvider } from "../../providers/registry.js";
import { intParam } from "./helpers.js";
import { isStringArray } from "../../contracts/guards.js";
import { readJsonObject } from "../../lib/requestBody.js";
export const api = new Hono();
api.get("/libraries/:id/override", (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid library id" }, 400);
  const ov = getLibraryOverride(id);
  return c.json(
    ov ?? { libraryId: id, priority: getProviderPriorities(), autoMatch: true }
  );
});

api.put("/libraries/:id/override", async (c) => {
  const id = intParam(c.req.param("id"));
  if (id === null) return c.json({ error: "Invalid library id" }, 400);
  // Partial merge: fields omitted from the body keep their current value, so a
  // client can flip a single option without snapshotting the rest.
  const body = await readJsonObject(c);
  if (!body) return c.json({ error: "Provide priority and/or autoMatch" }, 400);
  // Same rule as the global priority list: unique, known providers only.
  const { priority, autoMatch } = body;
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
  const cur = getLibraryOverride(id) ?? {
    libraryId: id,
    priority: getProviderPriorities(),
    autoMatch: true,
  };
  setLibraryOverride({
    libraryId: id,
    priority: priority ?? cur.priority,
    autoMatch: autoMatch ?? cur.autoMatch,
  });
  return c.json({ ok: true });
});

// ---------------- Watched searches ----------------
