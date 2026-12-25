import { Hono } from "hono";
import {
  appUpdateManager,
  type AppUpdateManager,
} from "../../services/appUpdate.js";

export function createAppUpdateRoutes(
  manager: AppUpdateManager = appUpdateManager
): Hono {
  const router = new Hono();

  router.get("/app-update/status", async (c) => {
    const force = c.req.query("refresh") === "1";
    const status = await manager.getStatus({ force });
    return c.json(status, 200, { "Cache-Control": "private, no-store" });
  });

  router.post("/app-update/check", async (c) => {
    const status = await manager.getStatus({ force: true });
    return c.json(status, 200, { "Cache-Control": "private, no-store" });
  });

  return router;
}

export const api = createAppUpdateRoutes();
