import assert from "node:assert/strict";
import { test } from "node:test";
import { VERSION_HEADER } from "../../server/src/contracts/webApp.js";

test("a reply from another version of the server is reported once", async (t) => {
  // Vite sets this at build time, and the module reads it when it loads.
  Object.assign(globalThis, { HTOSHO_APP_VERSION: "2.0.0" });
  const { OUT_OF_DATE_EVENT } = await import("../src/lib/api/core.js");
  const { jobs } = await import("../src/lib/api/jobs.js");
  const events: string[] = [];
  Object.assign(globalThis, {
    window: { dispatchEvent: (event: Event) => events.push(event.type) },
  });
  let headers: Record<string, string> = {};
  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json([], { headers }))
  );

  await jobs();
  headers = { [VERSION_HEADER]: "2.0.0" };
  await jobs();
  assert.deepEqual(events, [], "no version, and the same one, say nothing");

  headers = { [VERSION_HEADER]: "2.0.1" };
  assert.deepEqual(await jobs(), [], "the reply itself is still used");
  await jobs();
  assert.deepEqual(events, [OUT_OF_DATE_EVENT]);
});
