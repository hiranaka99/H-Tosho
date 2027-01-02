import { Hono } from "hono";
import { appUpdateManager } from "../../services/appUpdate.js";

export const api = new Hono();

api.use("/app-update/*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

api.get("/app-update/status", async (c) => {
  const force = c.req.query("refresh") === "1";
  return c.json(await appUpdateManager.getStatus({ force }));
});

api.post("/app-update/check", async (c) =>
  c.json(await appUpdateManager.getStatus({ force: true }))
);
