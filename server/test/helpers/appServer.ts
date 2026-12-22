/**
 * The app in a process of its own, on the data folder HTOSHO_DATA_DIR names:
 * no Task or download workers and no schedules. `startApp.ts` starts it.
 */
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { createApp } from "../../src/app.js";
import { closeDb, initDb } from "../../src/db/index.js";

initDb();
const server = serve({
  fetch: createApp({ webDist: process.argv[2] ?? null }).fetch,
  hostname: "127.0.0.1",
  port: 0,
});
server.once("listening", () => {
  process.send?.((server.address() as AddressInfo).port);
});
process.once("disconnect", () => {
  closeDb();
  process.exit(0);
});
