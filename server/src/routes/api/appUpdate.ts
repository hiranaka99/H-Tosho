import { Hono } from "hono";
import {
  appUpdateManager,
  type AppUpdateManager,
} from "../../services/appUpdate.js";

export function createAppUpdateRoutes(
  manager: AppUpdateManager = appUpdateManager
): Hono {
  const router = new Hono();
  router.use("/app-update/*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    await next();
  });

  router.get("/app-update/status", async (c) => {
    const force = c.req.query("refresh") === "1";
    return c.json(await manager.getStatus({ force }));
  });

  router.post("/app-update/check", async (c) =>
    c.json(await manager.getStatus({ force: true }))
  );

  return router;
}

export const api = createAppUpdateRoutes();
